import { executeShell } from "@oh-my-pi/pi-natives";
import type { CredentialHeaderSource, Model } from "@oh-my-pi/pi-catalog/types";
import { $envExact, directoryIsEnterable, getProjectDir, logger, ptree, untilAborted } from "@oh-my-pi/pi-utils";

const COMMAND_FAILURE_RETRY_MS = 30_000;

/** A reading of the monotonic clock (`performance.now()`) and of the wall clock (`Date.now()`). */
interface ClockReading {
	monotonic: number;
	wall: number;
}

/** A command's last successful output, and the clock readings at the start of the run that printed it. */
interface CommandResult {
	value: string;
	startedAt: ClockReading;
}

/** The run of a command in flight, which every resolution of the command while it runs shares. */
interface CommandRun {
	promise: Promise<string | undefined>;
	/**
	 * An eligible resolution ({@link ResolveConfigValueOptions.maxAgeMs}) started or joined it: an invalidation
	 * keeps it as the command's run, and its output is cached when it settles.
	 */
	adopted: boolean;
}

const commandResultCache = new Map<string, CommandResult>();
// When each failed run settled, on both clocks: each reader tests the 30 s backoff on its own clocks.
const commandFailureAt = new Map<string, ClockReading>();
const commandInFlight = new Map<string, CommandRun>();
const commandGeneration = new Map<string, number>();

/** How one caller resolves a config value. */
export interface ResolveConfigValueOptions {
	/**
	 * This caller's limit on the age of a `!command` output (a provider's `apiKeyMaxAgeSeconds`, in ms). At or
	 * past it, counted from the start of the run that printed the output, the resolution runs the command again;
	 * its failure backoff counts on the larger of both clocks. Without it the output stays until an invalidation,
	 * and a failure backs off on the wall clock alone, whatever limit another caller of the command has.
	 */
	maxAgeMs?: number;
}

/**
 * Materialize request headers for models and discovery without property-access side effects.
 * `credentialHeaders` names the headers it produces from the provider's API key ({@link createConfigHeaderResolver}).
 */
export type ConfigHeaderResolver = ((signal?: AbortSignal) => Promise<Record<string, string> | undefined>) & {
	readonly credentialHeaders?: readonly CredentialHeaderSource[];
};
/** One raw header layer or previously composed request-time resolver. */
export type ConfigHeaderSource = Record<string, string> | ConfigHeaderResolver | undefined;

/** Optional bearer-header derivation applied after explicitly configured header layers. */
export interface ConfigHeaderResolutionOptions {
	authHeader?: boolean;
	/** The provider's selected API key config: the `authHeader` bearer's source, and the value a key-carrying header repeats. */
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
 * Drop `command`'s cached output and failure backoff. A run in flight that an eligible resolution adopted stays
 * the run every caller shares, and its output is cached when it settles: it started after the output the
 * invalidation rejects. Any other run in flight only answers the callers it already has.
 */
function invalidateCommand(command: string): void {
	commandResultCache.delete(command);
	commandFailureAt.delete(command);
	if (commandInFlight.get(command)?.adopted) return;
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
		...commandFailureAt.keys(),
		...commandInFlight.keys(),
	])) {
		invalidateCommand(command);
	}
}

/**
 * Milliseconds until a failed command-backed value runs again for a caller with `options`; undefined when it is
 * not backing off. The backoff counts on the clocks {@link resolveConfigValue} tests for that caller.
 */
export function commandFailureRetryAfterMs(
	valueConfig: string | undefined,
	options?: ResolveConfigValueOptions,
): number | undefined {
	if (!isCommandConfigValue(valueConfig)) return undefined;
	const failedAt = commandFailureAt.get(commandKey(valueConfig));
	if (failedAt === undefined) return undefined;
	const waitedMs = options?.maxAgeMs === undefined ? Date.now() - failedAt.wall : elapsedMs(failedAt);
	return Math.min(COMMAND_FAILURE_RETRY_MS, Math.max(0, COMMAND_FAILURE_RETRY_MS - waitedMs));
}

function readClocks(): ClockReading {
	return { monotonic: performance.now(), wall: Date.now() };
}

/**
 * Time since `start`: the larger of the monotonic and the wall-clock time, so that neither a
 * backward step of the wall clock nor a sleep that stops the monotonic clock makes it shorter.
 */
function elapsedMs(start: ClockReading): number {
	return Math.max(performance.now() - start.monotonic, Date.now() - start.wall);
}

/**
 * Record a finished run of `command` and return what its callers get. A success replaces the
 * cached output. A failure backs off; when an earlier output is cached (an age run), that output
 * stays and is returned. A run an invalidation overtook only answers its own callers.
 */
function settleCommandRun(
	command: string,
	generation: number,
	startedAt: ClockReading,
	result: string | undefined,
): string | undefined {
	if ((commandGeneration.get(command) ?? 0) !== generation) return result;
	if (result !== undefined) {
		commandFailureAt.delete(command);
		commandResultCache.set(command, { value: result, startedAt });
		return result;
	}
	commandFailureAt.set(command, readClocks());
	const kept = commandResultCache.get(command);
	if (kept === undefined) return undefined;
	logger.warn("config: re-run of an age-limited !command key failed; sending its last output");
	return kept.value;
}

async function executeCommand(valueConfig: string, maxAgeMs: number | undefined): Promise<string | undefined> {
	const command = commandKey(valueConfig);

	const cached = commandResultCache.get(command);
	if (cached !== undefined && (maxAgeMs === undefined || elapsedMs(cached.startedAt) < maxAgeMs)) {
		return cached.value;
	}
	// A stale output is still the last good one: it serves until the backoff of a failed run ends.
	const failedAt = commandFailureAt.get(command);
	if (failedAt !== undefined) {
		const waitedMs = maxAgeMs === undefined ? Date.now() - failedAt.wall : elapsedMs(failedAt);
		if (waitedMs < COMMAND_FAILURE_RETRY_MS) return cached?.value;
	}

	// Every caller while a run is in flight shares it, an age run included. An eligible caller adopts it in
	// this same synchronous step, so no invalidation can come between its join and its adoption.
	const existing = commandInFlight.get(command);
	if (existing) {
		if (maxAgeMs !== undefined) existing.adopted = true;
		return await existing.promise;
	}

	const generation = commandGeneration.get(command) ?? 0;
	// The output's age counts from the start of the run that prints it.
	const startedAt = readClocks();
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
			if (commandInFlight.get(command)?.promise === promise) commandInFlight.delete(command);
		});

	commandInFlight.set(command, { promise, adopted: maxAgeMs !== undefined });
	return await promise;
}

/**
 * Resolve a configuration value. Command values execute asynchronously and successful stdout is
 * cached, keyed by command, until an invalidation or, for a caller with `options.maxAgeMs`, its age
 * limit; environment-backed and literal values stay live.
 */
export async function resolveConfigValue(
	valueConfig: string,
	options?: ResolveConfigValueOptions,
): Promise<string | undefined> {
	if (isCommandConfigValue(valueConfig)) return await executeCommand(valueConfig, options?.maxAgeMs);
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
 * A model's headers as a layer of a later composition. The model's `credentialHeaders` is what marks its
 * resolver's names: a resolver rebuilt across a thread or a clone carries no marks of its own.
 */
export function modelHeaderSource(
	model: Pick<Model, "headers" | "resolveHeaders" | "credentialHeaders">,
): ConfigHeaderSource {
	const resolveHeaders: ConfigHeaderResolver | undefined = model.resolveHeaders;
	if (!resolveHeaders) return model.headers;
	if (resolveHeaders.credentialHeaders === model.credentialHeaders) return resolveHeaders;
	return Object.assign((signal?: AbortSignal) => resolveHeaders(signal), {
		credentialHeaders: model.credentialHeaders,
	});
}

/**
 * The headers `sources` produce from the provider's API key: a name whose raw value is exactly the
 * selected API key command (`apiKeyCommand`), a composed layer's own names, and the `authHeader`
 * bearer. A later layer that sets a name drops its mark; no value is compared with a key. A composed
 * layer's names are known only when it resolves, so it keeps only its own marks.
 */
function composeCredentialHeaders(
	sources: readonly Exclude<ConfigHeaderSource, undefined>[],
	options: ConfigHeaderResolutionOptions | undefined,
): CredentialHeaderSource[] | undefined {
	const keyCommand = isCommandConfigValue(options?.apiKeyConfig) ? options.apiKeyConfig : undefined;
	let marks: CredentialHeaderSource[] = [];
	for (const source of sources) {
		if (typeof source === "function") {
			marks = source.credentialHeaders ? [...source.credentialHeaders] : [];
			continue;
		}
		for (const name in source) {
			const lowerName = name.toLowerCase();
			marks = marks.filter(mark => mark.name.toLowerCase() !== lowerName);
			if (keyCommand !== undefined && source[name] === keyCommand) marks.push({ name, source: "apiKeyCommand" });
		}
	}
	if (options?.authHeader && options.apiKeyConfig) {
		marks = marks.filter(mark => mark.name.toLowerCase() !== "authorization");
		marks.push({ name: "Authorization", source: "authHeader" });
	}
	return marks.length > 0 ? marks : undefined;
}

/**
 * Compose raw config headers and already-composed async header resolvers.
 * Later sources win. The returned resolver materializes a plain record at the
 * request boundary; no property access executes commands. Its `credentialHeaders`
 * names the headers it produces from the provider's API key, as plain data a model carries.
 */
export function createConfigHeaderResolver(
	sources: readonly ConfigHeaderSource[],
	options?: ConfigHeaderResolutionOptions,
): ConfigHeaderResolver | undefined {
	const active = sources.filter((source): source is Exclude<ConfigHeaderSource, undefined> => source !== undefined);
	if (active.length === 0 && (!options?.authHeader || !options.apiKeyConfig)) return undefined;
	const resolve = async (signal?: AbortSignal): Promise<Record<string, string> | undefined> => {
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
	const credentialHeaders = composeCredentialHeaders(active, options);
	return credentialHeaders ? Object.assign(resolve, { credentialHeaders }) : resolve;
}

/** Clear all command state. Exported for focused resolver tests. */
export function clearConfigValueCache(): void {
	// Runs in flight go first, so the invalidation keeps none of them.
	for (const command of commandInFlight.keys()) bumpCommandGeneration(command);
	commandInFlight.clear();
	invalidateAllCommandConfigs();
}
