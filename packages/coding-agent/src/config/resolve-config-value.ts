import { AsyncLocalStorage } from "node:async_hooks";
import { executeShell } from "@oh-my-pi/pi-natives";
import { $envExact, directoryIsEnterable, getProjectDir, logger, ptree, untilAborted } from "@oh-my-pi/pi-utils";

const COMMAND_FAILURE_RETRY_MS = 30_000;
const commandResultCache = new Map<string, string>();
const commandFailureRetryAt = new Map<string, number>();
const commandInFlight = new Map<string, Promise<string | undefined>>();
const commandGeneration = new Map<string, number>();
let commandValuesEnabled = true;
/** Counts {@link invalidateAllCommandConfigs} calls, which also invalidate commands no cache holds yet. */
let allCommandsGeneration = 0;

/**
 * One config value a resolution read: a `!command` by its text, with its invalidation generation when the resolution
 * started, or an environment variable by its name; and a memory-only digest of the value it gave (an empty or failed
 * one included). Never persisted and never sent.
 */
export interface ConfigValueDependency {
	readonly kind: "command" | "env";
	readonly name: string;
	readonly generation: number;
	readonly digest: string;
}

/** Receives each config value a resolution reads ({@link withConfigDependencySink}). */
export type ConfigDependencySink = (dependency: ConfigValueDependency) => void;

const dependencySinks = new AsyncLocalStorage<ConfigDependencySink>();
const invalidationListeners = new Set<(command: string | undefined) => void>();

/**
 * Runs `resolve` with `sink` receiving every command and environment value a config value resolution reads inside
 * it, in whatever code resolves it (a credential store's resolver included), so a caller learns what its answer
 * depends on without owning the resolver.
 */
export function withConfigDependencySink<T>(sink: ConfigDependencySink, resolve: () => T): T {
	return dependencySinks.run(sink, resolve);
}

/**
 * Calls `listener` with a command's text each time its cached value is invalidated, and with `undefined` when every
 * command's is. Returns the unsubscribe function; a listener that throws does not stop the others.
 */
export function onCommandConfigInvalidated(listener: (command: string | undefined) => void): () => void {
	invalidationListeners.add(listener);
	return () => void invalidationListeners.delete(listener);
}

function notifyCommandInvalidated(command: string | undefined): void {
	for (const listener of [...invalidationListeners]) {
		try {
			listener(command);
		} catch (error) {
			logger.warn("config: command invalidation listener failed", { error: String(error) });
		}
	}
}

/**
 * The invalidation generation of a command's text ({@link ConfigValueDependency.name}): it moves when the command's
 * value, or every command's value, is invalidated.
 */
export function commandConfigGeneration(command: string): number {
	return (commandGeneration.get(command) ?? 0) + allCommandsGeneration;
}

/** The text a `!command` value runs, as {@link ConfigValueDependency.name} and the invalidation listeners name it. */
export function commandConfigText(valueConfig: string): string {
	return commandKey(valueConfig);
}

/** A memory-only digest of a resolved config value; an empty and a missing value digest alike. */
export function configValueDigest(value: string | undefined): string {
	return Bun.hash(value ?? "").toString(36);
}

/** The digest of an environment variable's value now, as a {@link ConfigValueDependency} of kind `env` records it. */
export function environmentDigest(name: string): string {
	return configValueDigest($envExact(name) || undefined);
}

/** Whether a config value can name an environment variable, which {@link resolveConfigValue} then reads. */
function environmentName(valueConfig: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9_]*$/.test(valueConfig);
}

/** Materialize request headers for models and discovery without property-access side effects. */
export type ConfigHeaderResolver = (signal?: AbortSignal) => Promise<Record<string, string> | undefined>;
/** One raw header layer or previously composed request-time resolver. */
export type ConfigHeaderSource = Record<string, string> | ConfigHeaderResolver | undefined;

/** Optional bearer-header derivation applied after explicitly configured header layers. */
export interface ConfigHeaderResolutionOptions {
	authHeader?: boolean;
	apiKeyConfig?: string;
}

/** Identify command-backed values when collecting credentials that must be invalidated together. */
export function isCommandConfigValue(valueConfig: string | undefined): valueConfig is string {
	return valueConfig?.startsWith("!") === true;
}

function commandKey(valueConfig: string): string {
	return valueConfig.slice(1).trim();
}

/** Invalidate one command-backed value, including its failure backoff and pending cache generation. */
export function invalidateCommandConfig(valueConfig: string | undefined): void {
	if (!isCommandConfigValue(valueConfig)) return;
	const command = commandKey(valueConfig);
	commandResultCache.delete(command);
	commandFailureRetryAt.delete(command);
	commandInFlight.delete(command);
	commandGeneration.set(command, (commandGeneration.get(command) ?? 0) + 1);
	notifyCommandInvalidated(command);
}

/** Invalidate every command-backed value without cancelling shared in-flight processes. */
export function invalidateAllCommandConfigs(): void {
	for (const command of new Set([
		...commandResultCache.keys(),
		...commandFailureRetryAt.keys(),
		...commandInFlight.keys(),
	])) {
		commandGeneration.set(command, (commandGeneration.get(command) ?? 0) + 1);
	}
	commandResultCache.clear();
	commandFailureRetryAt.clear();
	commandInFlight.clear();
	allCommandsGeneration++;
	notifyCommandInvalidated(undefined);
}

/** Milliseconds until a failed command-backed value runs again; undefined when it is not backing off. */
export function commandFailureRetryAfterMs(valueConfig: string | undefined): number | undefined {
	if (!isCommandConfigValue(valueConfig)) return undefined;
	const retryAt = commandFailureRetryAt.get(commandKey(valueConfig));
	return retryAt === undefined ? undefined : Math.min(COMMAND_FAILURE_RETRY_MS, Math.max(0, retryAt - Date.now()));
}

async function executeCommand(valueConfig: string): Promise<string | undefined> {
	const command = commandKey(valueConfig);

	const cached = commandResultCache.get(command);
	if (cached) return cached;
	const retryAt = commandFailureRetryAt.get(command);
	if (retryAt !== undefined && Date.now() < retryAt) return cached;

	const existing = commandInFlight.get(command);
	if (existing) return await existing;

	const generation = commandGeneration.get(command) ?? 0;
	const promise: Promise<string | undefined> = (async () => {
		const cwd = getProjectDir();
		if (!(await directoryIsEnterable(cwd))) return undefined;
		return await runShellCommand(command, 10_000, cwd, true);
	})()
		.then(result => {
			if ((commandGeneration.get(command) ?? 0) !== generation) return result;
			if (!result) {
				commandFailureRetryAt.set(command, Date.now() + COMMAND_FAILURE_RETRY_MS);
				if (result === "") commandResultCache.set(command, result);
				else commandResultCache.delete(command);
			} else {
				commandFailureRetryAt.delete(command);
				commandResultCache.set(command, result);
			}
			return result;
		})
		.catch(error => {
			const code =
				typeof (error as NodeJS.ErrnoException | null)?.code === "string"
					? (error as NodeJS.ErrnoException).code
					: "unknown";
			logger.warn("config: !command value resolution failed", { code });
			if ((commandGeneration.get(command) ?? 0) === generation) {
				commandFailureRetryAt.set(command, Date.now() + COMMAND_FAILURE_RETRY_MS);
				commandResultCache.delete(command);
			}
			return undefined;
		})
		.finally(() => {
			if (commandInFlight.get(command) === promise) commandInFlight.delete(command);
		});

	commandInFlight.set(command, promise);
	return await promise;
}

/**
 * Allow or forbid executing `!command` values in this process. Metadata-only
 * callers (`omp models ls`) disable it so listing never runs secret helpers;
 * disabled command values resolve to `undefined`.
 */
export function setCommandConfigValuesEnabled(enabled: boolean): void {
	commandValuesEnabled = enabled;
}

/**
 * Resolve a configuration value. Command values execute asynchronously and
 * successful stdout is cached; environment-backed and literal values stay live.
 * A {@link withConfigDependencySink} sink in scope receives the command or
 * environment variable it read.
 */
export async function resolveConfigValue(valueConfig: string): Promise<string | undefined> {
	if (isCommandConfigValue(valueConfig)) {
		if (!commandValuesEnabled) return undefined;
		return (await resolveCommandValue(valueConfig)) || undefined;
	}
	const envValue = $envExact(valueConfig);
	if (environmentName(valueConfig)) {
		dependencySinks.getStore()?.({
			kind: "env",
			name: valueConfig,
			generation: 0,
			digest: configValueDigest(envValue || undefined),
		});
	}
	return envValue || valueConfig;
}

/** Runs of one command value a resolution makes at most when invalidations keep landing during its runs. */
const COMMAND_STALE_RUNS = 3;

/**
 * Runs a command value ({@link executeCommand}) under the generation read before the run. An invalidation during the
 * run makes its output a stale answer, which the cache already refuses; it is run again, a few times at most, so the
 * caller gets the value the invalidation asked for. The sink in scope receives the command with the generation of
 * the run it answers with.
 */
async function resolveCommandValue(valueConfig: string): Promise<string | undefined> {
	const sink = dependencySinks.getStore();
	const name = commandKey(valueConfig);
	for (let run = 1; ; run++) {
		const generation = commandConfigGeneration(name);
		const value = await executeCommand(valueConfig);
		if (commandConfigGeneration(name) !== generation && run < COMMAND_STALE_RUNS) continue;
		sink?.({ kind: "command", name, generation, digest: configValueDigest(value || undefined) });
		return value;
	}
}

/**
 * The value {@link resolveConfigValue} gives now, when it needs no command: an environment-backed or literal value.
 * Undefined for a `!command` value, which only an asynchronous resolve can name.
 */
export function resolveConfigValueNow(valueConfig: string): string | undefined {
	if (isCommandConfigValue(valueConfig)) return undefined;
	return $envExact(valueConfig) || valueConfig;
}

/** What a configured value names now: a `!command`, a set environment variable, or its own literal text. */
export function configValueKind(valueConfig: string): "command" | "env" | "literal" {
	if (isCommandConfigValue(valueConfig)) return "command";
	return $envExact(valueConfig) ? "env" : "literal";
}

/**
 * The value {@link resolveConfigValue} gives now without running anything: an environment-backed or literal value, or
 * a command's stored successful output. Undefined for a command with no stored output.
 */
export function resolveConfigValueCached(valueConfig: string): string | undefined {
	if (isCommandConfigValue(valueConfig)) return commandResultCache.get(commandKey(valueConfig)) || undefined;
	return $envExact(valueConfig) || valueConfig;
}

/**
 * Run one command-backed value with isolated stdio and a bounded process tree.
 * POSIX uses an absolute shell, a detached process group, and Linux subreaper
 * supervision so descendants cannot survive timeout. Windows runs the command
 * in the embedded bash engine with native process-tree cancellation.
 */
export async function runShellCommand(
	command: string,
	timeoutMs: number,
	cwd: string = getProjectDir(),
	keepEmptyOutput = false,
): Promise<string | undefined> {
	try {
		if (process.platform === "win32") {
			let output = "";
			const result = await executeShell({ command, cwd, timeoutMs }, (err, chunk) => {
				if (!err) output += chunk;
			});
			if (result.timedOut || result.exitCode !== 0) return undefined;
			const trimmed = output.trim();
			return trimmed || (keepEmptyOutput ? "" : undefined);
		}

		const result = await ptree.exec(["/bin/sh", "-c", command], {
			cwd,
			timeout: timeoutMs,
			allowNonZero: true,
			allowAbort: true,
			detached: true,
			subreaper: process.platform === "linux",
		});
		if (!result.ok || result.exitError?.aborted) return undefined;
		const trimmed = result.stdout.trim();
		return trimmed || (keepEmptyOutput ? "" : undefined);
	} catch {
		return undefined;
	}
}

/** Apply the winning configured list headers. A successful empty command omits its header. */
export async function resolveModelListHeaders(
	headers: Headers,
	configured: Readonly<Record<string, string>> | undefined,
	signal?: AbortSignal,
): Promise<void> {
	for (const [name, value] of Object.entries(configured ?? {})) {
		if (headers.has(name)) continue;
		const command = isCommandConfigValue(value);
		if (command && !commandValuesEnabled) throw new Error("model list requires a disabled header command");
		const resolved = await untilAborted(signal, () =>
			command ? resolveCommandValue(value) : resolveConfigValue(value),
		);
		if (command && resolved === undefined) throw new Error("model list header command failed");
		if (resolved) headers.set(name, resolved);
	}
}

/** Resolve one raw header record, preserving declaration order and omitting empty values. */
export async function resolveConfigHeaders(
	headers: Record<string, string> | undefined,
	signal?: AbortSignal,
): Promise<Record<string, string> | undefined> {
	signal?.throwIfAborted();
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	let hasResolved = false;
	for (const key in headers) {
		const next = await untilAborted(signal, () => resolveConfigValue(headers[key]));
		if (!next) continue;
		resolved[key] = next;
		hasResolved = true;
	}
	return hasResolved ? resolved : undefined;
}

/**
 * Compose raw config headers and already-composed async header resolvers.
 * Later sources win. The returned resolver materializes a plain record at the
 * request boundary; no property access executes commands.
 */
export function createConfigHeaderResolver(
	sources: readonly ConfigHeaderSource[],
	options?: ConfigHeaderResolutionOptions,
): ConfigHeaderResolver | undefined {
	const active = sources.filter((source): source is Exclude<ConfigHeaderSource, undefined> => source !== undefined);
	if (active.length === 0 && (!options?.authHeader || !options.apiKeyConfig)) return undefined;
	return async signal => {
		signal?.throwIfAborted();
		const resolved: Record<string, string> = {};
		let hasResolved = false;
		for (const source of active) {
			const next =
				typeof source === "function"
					? await untilAborted(signal, () => source(signal))
					: await resolveConfigHeaders(source, signal);
			signal?.throwIfAborted();
			if (!next) continue;
			for (const key in next) {
				resolved[key] = next[key];
				hasResolved = true;
			}
		}
		if (options?.authHeader && options.apiKeyConfig) {
			const keyConfig = options.apiKeyConfig;
			const apiKey = await untilAborted(signal, () => resolveConfigValue(keyConfig));
			if (apiKey) {
				resolved.Authorization = `Bearer ${apiKey}`;
				hasResolved = true;
			}
		}
		return hasResolved ? resolved : undefined;
	};
}
