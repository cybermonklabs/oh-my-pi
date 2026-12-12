import { executeShell } from "@oh-my-pi/pi-natives";
import { $envExact, directoryIsEnterable, getProjectDir, logger, ptree, untilAborted } from "@oh-my-pi/pi-utils";

const COMMAND_FAILURE_RETRY_MS = 30_000;

/** A command's last successful output and when, on the monotonic clock, the run that printed it started. */
interface CommandResult {
	value: string;
	startedAt: number;
}

/** When a failed command may run again, and the clock that deadline is on. */
interface CommandRetry {
	at: number;
	/** `performance.now()` for a command with an age limit, `Date.now()` otherwise. */
	monotonic: boolean;
}

/**
 * Reads an age-limited command's output through the thread that sends the provider's key (a
 * worker's mirror registry asks main for the provider's key), or returns `undefined` when that
 * key does not come from the command: the command then runs in this thread.
 */
export type CommandOwnerRead = () => Promise<string | undefined> | undefined;

/** One provider's limit on the age of a command's output. */
interface CommandMaxAge {
	command: string;
	maxAgeMs: number;
	/** The provider that set it, named when a re-run fails. */
	provider: string;
	/** Where this thread reads the command's output instead of running it. */
	ownerRead?: CommandOwnerRead;
}

const commandResultCache = new Map<string, CommandResult>();
const commandFailureRetryAt = new Map<string, CommandRetry>();
const commandInFlight = new Map<string, Promise<string | undefined>>();
const commandGeneration = new Map<string, number>();
// The limits each scope (one model registry's load of models.yml) registered, and the
// smallest limit per command across every scope: providers sharing a command share its output.
const commandMaxAgesByScope = new Map<object, CommandMaxAge[]>();
const commandMaxAgeMs = new Map<string, number>();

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

/**
 * Drop `command`'s cached output and failure backoff. A run of an age-limited command in flight stays
 * the run every caller shares, and its output is cached when it settles: it started after the output
 * the invalidation rejects. Any other run in flight only answers the callers it already has.
 */
function invalidateCommand(command: string): void {
	commandResultCache.delete(command);
	commandFailureRetryAt.delete(command);
	if (commandMaxAgeMs.has(command) && commandInFlight.has(command)) return;
	commandInFlight.delete(command);
	bumpCommandGeneration(command);
}

/** Make every run of `command` started before now answer only its own callers. */
function bumpCommandGeneration(command: string): void {
	commandGeneration.set(command, (commandGeneration.get(command) ?? 0) + 1);
}

/** Invalidate one command-backed value, including its failure backoff and pending cache generation ({@link invalidateCommand}). */
export function invalidateCommandConfig(valueConfig: string | undefined): void {
	if (!isCommandConfigValue(valueConfig)) return;
	invalidateCommand(commandKey(valueConfig));
}

/** Invalidate every command-backed value without cancelling shared in-flight processes. */
export function invalidateAllCommandConfigs(): void {
	for (const command of new Set([
		...commandResultCache.keys(),
		...commandFailureRetryAt.keys(),
		...commandInFlight.keys(),
	])) {
		invalidateCommand(command);
	}
}

/** Milliseconds until a failed command-backed value runs again; undefined when it is not backing off. */
export function commandFailureRetryAfterMs(valueConfig: string | undefined): number | undefined {
	if (!isCommandConfigValue(valueConfig)) return undefined;
	const retry = commandFailureRetryAt.get(commandKey(valueConfig));
	// Read on the clock the deadline was set on (see `settleCommandRun`).
	return retry === undefined
		? undefined
		: Math.min(COMMAND_FAILURE_RETRY_MS, Math.max(0, retry.at - commandRetryClock(retry.monotonic)));
}

/**
 * Limit the age of `valueConfig`'s output for `scope` (a model registry's load of models.yml):
 * past `maxAgeSeconds` from the start of the run that printed it, the next resolution runs the
 * command again. A command's limit is the smallest any scope registered for it. `provider` names
 * the provider in the warning of a failed re-run. With `ownerRead` (a worker's mirror registry),
 * this thread reads the command's output through it rather than run the command; the first one
 * registered for a command serves it. Values other than `!command` are ignored.
 */
export function registerCommandMaxAge(
	scope: object,
	valueConfig: string,
	maxAgeSeconds: number,
	provider: string,
	ownerRead?: CommandOwnerRead,
): void {
	if (!isCommandConfigValue(valueConfig)) return;
	const command = commandKey(valueConfig);
	const maxAgeMs = maxAgeSeconds * 1_000;
	const limit: CommandMaxAge = { command, maxAgeMs, provider, ownerRead };
	const limits = commandMaxAgesByScope.get(scope);
	if (limits) limits.push(limit);
	else commandMaxAgesByScope.set(scope, [limit]);
	lowerCommandMaxAge(command, maxAgeMs);
}

/** Drop every limit `scope` registered; it registers its current ones again after this. */
export function clearCommandMaxAges(scope: object): void {
	if (!commandMaxAgesByScope.delete(scope)) return;
	commandMaxAgeMs.clear();
	for (const limits of commandMaxAgesByScope.values()) {
		for (const { command, maxAgeMs } of limits) lowerCommandMaxAge(command, maxAgeMs);
	}
}

/** Make `maxAgeMs` the limit of `command` when it is smaller than the one in force. */
function lowerCommandMaxAge(command: string, maxAgeMs: number): void {
	const current = commandMaxAgeMs.get(command);
	if (current === undefined || maxAgeMs < current) commandMaxAgeMs.set(command, maxAgeMs);
}

/** Whether `valueConfig` is a `!command` whose output has an age limit. */
export function hasCommandMaxAge(valueConfig: string | undefined): boolean {
	return isCommandConfigValue(valueConfig) && commandMaxAgeMs.has(commandKey(valueConfig));
}

/** Every provider that set a limit on `command`, in registration order. */
function commandMaxAgeProviders(command: string): string[] {
	const providers: string[] = [];
	for (const limits of commandMaxAgesByScope.values()) {
		for (const limit of limits) {
			if (limit.command === command) providers.push(limit.provider);
		}
	}
	return providers;
}

/** The first {@link CommandOwnerRead} registered with a limit on `command`. */
function commandOwnerRead(command: string): CommandOwnerRead | undefined {
	for (const limits of commandMaxAgesByScope.values()) {
		for (const limit of limits) {
			if (limit.command === command && limit.ownerRead) return limit.ownerRead;
		}
	}
	return undefined;
}

/** The clock a failure backoff deadline is on: monotonic for a command with an age limit, else the wall clock. */
function commandRetryClock(monotonic: boolean): number {
	return monotonic ? performance.now() : Date.now();
}

/**
 * Record a finished run of `command` and return what its callers get. A success replaces the
 * cached output. A failure backs off; when an earlier output is cached (a re-run of an
 * age-limited command), that output stays and is returned. A run an invalidation overtook
 * only answers its own callers.
 */
function settleCommandRun(
	command: string,
	generation: number,
	startedAt: number,
	result: string | undefined,
): string | undefined {
	if ((commandGeneration.get(command) ?? 0) !== generation) return result;
	if (result !== undefined) {
		commandFailureRetryAt.delete(command);
		commandResultCache.set(command, { value: result, startedAt });
		return result;
	}
	// A failed command waits 30 s: with an age limit on the monotonic clock, as its age is; otherwise
	// on the wall clock.
	const monotonic = commandMaxAgeMs.has(command);
	commandFailureRetryAt.set(command, {
		at: commandRetryClock(monotonic) + COMMAND_FAILURE_RETRY_MS,
		monotonic,
	});
	const kept = commandResultCache.get(command);
	if (kept === undefined) return undefined;
	logger.warn("config: re-run of an age-limited !command key failed; sending its last output", {
		providers: commandMaxAgeProviders(command),
	});
	return kept.value;
}

async function executeCommand(valueConfig: string): Promise<string | undefined> {
	const command = commandKey(valueConfig);
	const maxAgeMs = commandMaxAgeMs.get(command);
	// A worker's mirror reads an age-limited key through the thread that sends it as `apiKey`.
	const ownerRead = maxAgeMs === undefined ? undefined : commandOwnerRead(command)?.();
	if (ownerRead) return await ownerRead;

	const cached = commandResultCache.get(command);
	if (cached !== undefined && (maxAgeMs === undefined || performance.now() - cached.startedAt < maxAgeMs)) {
		return cached.value;
	}
	// A stale output is still the last good one: it serves until the backoff of a failed re-run ends.
	const retry = commandFailureRetryAt.get(command);
	if (retry !== undefined && commandRetryClock(retry.monotonic) < retry.at) return cached?.value;

	// Every caller while a run is in flight shares it, a stale output's re-run included.
	const existing = commandInFlight.get(command);
	if (existing) return await existing;

	const generation = commandGeneration.get(command) ?? 0;
	// The output's age counts from the start of the run that prints it.
	const startedAt = performance.now();
	const promise: Promise<string | undefined> = (async () => {
		const cwd = getProjectDir();
		if (!(await directoryIsEnterable(cwd))) return undefined;
		return await runShellCommand(command, 10_000, cwd);
	})()
		.catch(error => {
			const code =
				typeof (error as NodeJS.ErrnoException | null)?.code === "string"
					? (error as NodeJS.ErrnoException).code
					: "unknown";
			logger.warn("config: !command value resolution failed", { code });
			return undefined;
		})
		.then(result => settleCommandRun(command, generation, startedAt, result))
		.finally(() => {
			if (commandInFlight.get(command) === promise) commandInFlight.delete(command);
		});

	commandInFlight.set(command, promise);
	return await promise;
}

/**
 * Resolve a configuration value. Command values execute asynchronously and
 * successful stdout is cached (until its age limit, see {@link registerCommandMaxAge});
 * environment-backed and literal values stay live.
 */
export async function resolveConfigValue(valueConfig: string): Promise<string | undefined> {
	if (isCommandConfigValue(valueConfig)) return await executeCommand(valueConfig);
	const envValue = $envExact(valueConfig);
	return envValue || valueConfig;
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
): Promise<string | undefined> {
	try {
		if (process.platform === "win32") {
			let output = "";
			const result = await executeShell({ command, cwd, timeoutMs }, (err, chunk) => {
				if (!err) output += chunk;
			});
			if (result.timedOut || result.exitCode !== 0) return undefined;
			const trimmed = output.trim();
			return trimmed.length > 0 ? trimmed : undefined;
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
		return trimmed.length > 0 ? trimmed : undefined;
	} catch {
		return undefined;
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

/** Clear all command state. Exported for focused resolver tests. */
export function clearConfigValueCache(): void {
	// Runs in flight go first, so the invalidation keeps none of them.
	for (const command of commandInFlight.keys()) bumpCommandGeneration(command);
	commandInFlight.clear();
	invalidateAllCommandConfigs();
}
