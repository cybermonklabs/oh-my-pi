import { AsyncLocalStorage } from "node:async_hooks";
import { filterProcessEnv, isSafeEnvName, isSafeEnvValue } from "./env";

const active = new AsyncLocalStorage<SessionEnvironment>();
const hostEnv = process.env;
const normalize = process.platform === "win32" ? (key: string) => key.toUpperCase() : (key: string) => key;

/**
 * Legacy extensions export through process.env. Route those writes to the session whose
 * callback is running, so overlapping factories and handlers cannot capture each other's exports.
 * Calls outside extension execution keep using the process's ordinary environment.
 */
export class SessionEnvironment {
	constructor(private readonly defaults?: SessionEnvironment) {}

	inherit(source: SessionEnvironment): void {
		for (const [name, value] of source.#changes) this.#changes.set(name, value);
	}
	readonly #changes = new Map<string, string | undefined>();

	static current(): SessionEnvironment | undefined {
		return active.getStore();
	}

	run<T>(fn: () => T): T {
		if (process.env === hostEnv) process.env = scopedEnv;
		return active.run(this, fn);
	}

	get(key: string): string | undefined {
		const name = normalize(key);
		if (this.#changes.has(name)) return this.#changes.get(name);
		return this.defaults ? this.defaults.get(key) : hostEnv[key];
	}

	set(key: string, value: string | undefined): void {
		if (isSafeEnvName(key) && (value === undefined || isSafeEnvValue(value))) {
			this.#changes.set(normalize(key), value);
		}
	}

	get names(): IterableIterator<string> {
		return this.defaults ? new Set([...this.defaults.names, ...this.#changes.keys()]).values() : this.#changes.keys();
	}

	apply(env: Record<string, string>): Record<string, string> {
		this.defaults?.apply(env);
		for (const name of Object.keys(env)) {
			if (this.#changes.has(normalize(name))) delete env[name];
		}
		for (const [name, value] of this.#changes) {
			if (value !== undefined) env[name] = value;
		}
		return env;
	}
}

const scopedEnv = new Proxy(hostEnv, {
	get(target, key) {
		const session = active.getStore();
		return session && typeof key === "string" ? session.get(key) : Reflect.get(target, key);
	},
	set(target, key, value) {
		const session = active.getStore();
		if (!session || typeof key !== "string") return Reflect.set(target, key, value);
		session.set(key, String(value));
		return true;
	},
	deleteProperty(target, key) {
		const session = active.getStore();
		if (!session || typeof key !== "string") return Reflect.deleteProperty(target, key);
		session.set(key, undefined);
		return true;
	},
	has(target, key) {
		const session = active.getStore();
		return session && typeof key === "string" ? session.get(key) !== undefined : Reflect.has(target, key);
	},
	ownKeys(target) {
		const session = active.getStore();
		return session ? Object.keys(session.apply(filterProcessEnv(target))) : Reflect.ownKeys(target);
	},
	getOwnPropertyDescriptor(target, key) {
		const session = active.getStore();
		if (!session || typeof key !== "string") return Reflect.getOwnPropertyDescriptor(target, key);
		const value = session.get(key);
		return value === undefined ? undefined : { configurable: true, enumerable: true, writable: true, value };
	},
});
