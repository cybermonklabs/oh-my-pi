import { type ApiKeySource, setApiKeySource } from "@oh-my-pi/pi-ai/utils/api-key-reread";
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
 * Whether this thread reads an age-limited command's output through the thread that owns its runs
 * ({@link attachCommandOutputOwner}) rather than run it here: a worker's mirror registry reads it from
 * main while main's key for the provider comes from the command.
 */
export type CommandOwnerGate = () => boolean;

/** One provider's limit on the age of a command's output. */
interface CommandMaxAge {
	command: string;
	maxAgeMs: number;
	/** The provider that set it, named when a re-run fails. */
	provider: string;
	readsThroughOwner?: CommandOwnerGate;
}

/** An age-limited command's output as main hands it to a worker: the value, and how long from now it stays current. */
export interface CommandOutputGrant {
	value: string;
	remainingMs: number;
}

/** Main's answer to a worker's read of a command: its output now (`undefined` when it has none) and how long it stays current. */
export interface CommandOutputAnswer {
	value: string | undefined;
	remainingMs: number;
}

/** Every output of one age-limited command main knows, oldest first, and the current one while it stays current. */
export interface CommandOutputRecord {
	command: string;
	values: string[];
	current?: CommandOutputGrant;
}

/** How a worker reads age-limited command outputs from main (wired by `thread/services/auth.ts`). */
export interface CommandOutputOwner {
	/** Main's output of `command` under its age rule; `undefined` when main holds no limit for `command`. */
	current(command: string): Promise<CommandOutputAnswer | undefined>;
}

/** Receives each output main records for an age-limited command. */
export type CommandOutputListener = (command: string, grant: CommandOutputGrant) => void;

/** A worker's read through main: main's output (`undefined` when it has none), or `undefined` when main refused. */
type OwnerRead = { value: string | undefined } | undefined;

const commandResultCache = new Map<string, CommandResult>();
const commandFailureRetryAt = new Map<string, CommandRetry>();
const commandInFlight = new Map<string, Promise<string | undefined>>();
const commandGeneration = new Map<string, number>();
// The limits each scope (one model registry's load of models.yml) registered, and the
// smallest limit per command across every scope: providers sharing a command share its output.
const commandMaxAgesByScope = new Map<object, CommandMaxAge[]>();
const commandMaxAgeMs = new Map<string, number>();
/**
 * Each output of an age-limited command this thread knows, current or earlier, mapped to its
 * command: this thread's runs and, in a worker, the outputs main handed over. Kept while the
 * command has a limit (a worker keeps main's for its life), so a copy of any of them, however old,
 * is recognized at the send (`@oh-my-pi/pi-ai/utils/api-key-reread`). Replaced, never mutated.
 */
let commandOutputs: ReadonlyMap<string, string> = new Map();
/** Main: the workers that receive each output main records. */
const commandOutputListeners = new Set<CommandOutputListener>();
/** Worker: main, which owns the runs of age-limited commands; unset on main. */
let commandOutputOwner: CommandOutputOwner | undefined;
/** Worker: the outputs main handed over, each with the `performance.now()` until which it stays current. */
const ownerGrants = new Map<string, { value: string; until: number }>();
/** Worker: reads through main in flight, one per command, shared by every caller. */
const ownerReads = new Map<string, Promise<OwnerRead>>();
/** Worker: commands main holds no limit for; this thread runs them itself, under its own limit. */
const ownerRefusals = new Set<string>();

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
	ownerGrants.delete(command);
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

/**
 * Limit the age of `valueConfig`'s output for `scope` (a model registry's load of models.yml):
 * past `maxAgeSeconds` from the start of the run that printed it, the next resolution runs the
 * command again. A command's limit is the smallest any scope registered for it. `provider` names
 * the provider in the warning of a failed re-run. With `readsThroughOwner` (a worker's mirror
 * registry), this thread reads the command's output through main while it says so rather than run
 * the command; the first one registered for a command decides. Values other than `!command` are ignored.
 */
export function registerCommandMaxAge(
	scope: object,
	valueConfig: string,
	maxAgeSeconds: number,
	provider: string,
	readsThroughOwner?: CommandOwnerGate,
): void {
	if (!isCommandConfigValue(valueConfig)) return;
	const command = commandKey(valueConfig);
	const maxAgeMs = maxAgeSeconds * 1_000;
	const limit: CommandMaxAge = { command, maxAgeMs, provider, readsThroughOwner };
	const limits = commandMaxAgesByScope.get(scope);
	if (limits) limits.push(limit);
	else commandMaxAgesByScope.set(scope, [limit]);
	lowerCommandMaxAge(command, maxAgeMs);
	// An output cached before the limit (a load that added it) may still be served under it.
	const cached = commandResultCache.get(command);
	if (cached !== undefined) recordCommandOutput(command, cached.value);
}

/**
 * Drop every limit `scope` registered; it registers its current ones again after this. Main then
 * drops the outputs of each command left with no limit, once that reload is over: a value it printed
 * goes out as is again.
 */
export function clearCommandMaxAges(scope: object): void {
	if (!commandMaxAgesByScope.delete(scope)) return;
	commandMaxAgeMs.clear();
	for (const limits of commandMaxAgesByScope.values()) {
		for (const { command, maxAgeMs } of limits) lowerCommandMaxAge(command, maxAgeMs);
	}
	if (!commandOutputOwner) queueMicrotask(dropUnlimitedCommandOutputs);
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

/** Whether the first {@link CommandOwnerGate} registered with a limit on `command` reads it through main now. */
function commandReadsThroughOwner(command: string): boolean {
	for (const limits of commandMaxAgesByScope.values()) {
		for (const limit of limits) {
			if (limit.command === command && limit.readsThroughOwner) return limit.readsThroughOwner();
		}
	}
	return false;
}

/** Record `value` as an output of `command`: a run of it here, or main's output in a worker. */
function recordCommandOutput(command: string, value: string): void {
	if (commandOutputs.get(value) !== command) commandOutputs = new Map(commandOutputs).set(value, command);
}

/** Drop the outputs of every command that has no age limit any more. */
function dropUnlimitedCommandOutputs(): void {
	let kept: Map<string, string> | undefined;
	for (const [value, command] of commandOutputs) {
		if (commandMaxAgeMs.has(command)) continue;
		kept ??= new Map(commandOutputs);
		kept.delete(value);
	}
	if (kept) commandOutputs = kept;
}

/**
 * How long from now `command`'s cached output stays what a resolution returns: until its age limit,
 * or, past it, until the backoff of a failed re-run ends.
 */
function commandOutputRemainingMs(command: string): number {
	const maxAgeMs = commandMaxAgeMs.get(command);
	const cached = commandResultCache.get(command);
	if (maxAgeMs === undefined || cached === undefined) return 0;
	const fresh = maxAgeMs - (performance.now() - cached.startedAt);
	if (fresh > 0) return fresh;
	const retry = commandFailureRetryAt.get(command);
	return retry === undefined ? 0 : Math.max(0, retry.at - commandRetryClock(retry.monotonic));
}

/** Record a new output of an age-limited command and hand it to every worker, ahead of any reply that carries it. */
function publishCommandOutput(command: string, value: string): void {
	recordCommandOutput(command, value);
	if (commandOutputListeners.size === 0) return;
	const grant: CommandOutputGrant = { value, remainingMs: commandOutputRemainingMs(command) };
	for (const listener of commandOutputListeners) listener(command, grant);
}

/** Worker: hold `grant` as `command`'s output for as long as main said it stays current. */
function grantOwnerOutput(command: string, grant: CommandOutputGrant): void {
	recordCommandOutput(command, grant.value);
	ownerGrants.set(command, { value: grant.value, until: performance.now() + grant.remainingMs });
}

/** Worker: read `command` through main: main's last output while it stays current, else main's answer now. */
async function readThroughOwner(owner: CommandOutputOwner, command: string): Promise<OwnerRead> {
	const grant = ownerGrants.get(command);
	if (grant !== undefined && performance.now() < grant.until) return { value: grant.value };
	let read = ownerReads.get(command);
	if (!read) {
		read = askOwner(owner, command).finally(() => ownerReads.delete(command));
		ownerReads.set(command, read);
	}
	return await read;
}

async function askOwner(owner: CommandOutputOwner, command: string): Promise<OwnerRead> {
	let answer: CommandOutputAnswer | undefined;
	try {
		answer = await owner.current(command);
	} catch (error) {
		logger.debug("config: reading a !command output through the main thread failed", { error: String(error) });
		return undefined;
	}
	if (!answer) {
		ownerRefusals.add(command);
		return undefined;
	}
	if (answer.value !== undefined) grantOwnerOutput(command, { value: answer.value, remainingMs: answer.remainingMs });
	return { value: answer.value };
}

/**
 * `command`'s output now under its age rule, for the rewrite at a send: a worker asks main first (main's
 * last output while it stays current), then runs the command itself under its own limit when main holds
 * none; main reuses its output, or runs the command or joins the run in flight. `undefined` for a
 * command with no age limit: a value it printed goes out as is.
 */
async function currentCommandOutput(command: string): Promise<string | undefined> {
	if (commandOutputOwner && !ownerRefusals.has(command)) {
		const owned = await readThroughOwner(commandOutputOwner, command);
		if (owned) return owned.value;
	}
	return commandMaxAgeMs.has(command) ? executeCommand(command) : undefined;
}

/** This thread's source of aging key values for every send (see `@oh-my-pi/pi-ai/utils/api-key-reread`). */
const commandKeySource: ApiKeySource = {
	get values() {
		return commandOutputs;
	},
	current: (command, signal) => untilAborted(signal, () => currentCommandOutput(command)),
};

/**
 * Make this thread's sends carry the current output of an age-limited `!command` in place of any
 * earlier one: the owner registry installs it on main, the auth service in each worker.
 */
export function installCommandKeySource(): void {
	setApiKeySource(commandKeySource);
}

/**
 * Main: subscribe `listener` to each output main records for an age-limited command, and return
 * every output recorded before, atomically, so a worker misses none.
 */
export function watchCommandOutputs(listener: CommandOutputListener): {
	outputs: CommandOutputRecord[];
	unsubscribe: () => void;
} {
	commandOutputListeners.add(listener);
	const byCommand = new Map<string, string[]>();
	for (const [value, command] of commandOutputs) {
		const values = byCommand.get(command);
		if (values) values.push(value);
		else byCommand.set(command, [value]);
	}
	const outputs = Array.from(byCommand, ([command, values]): CommandOutputRecord => {
		const cached = commandResultCache.get(command);
		const remainingMs = commandOutputRemainingMs(command);
		return cached && remainingMs > 0
			? { command, values, current: { value: cached.value, remainingMs } }
			: { command, values };
	});
	return { outputs, unsubscribe: () => commandOutputListeners.delete(listener) };
}

/**
 * Main: answer a worker's read of `command` ({@link CommandOutputOwner}): its output under its age
 * rule and how long it stays current. `undefined` for a command main holds no limit for, so no
 * string from a worker runs as a shell command, and a command whose limit was cleared never runs
 * on this path.
 */
export async function answerCommandOutput(command: string): Promise<CommandOutputAnswer | undefined> {
	if (!commandMaxAgeMs.has(command)) return undefined;
	const value = await executeCommand(command);
	return { value, remainingMs: commandOutputRemainingMs(command) };
}

/**
 * Worker: read age-limited command outputs through main (`owner`), starting from those main
 * recorded before (`outputs`), and install this thread's key source. Outputs main records later
 * arrive through {@link receiveCommandOutput}, ahead of any reply that carries them.
 */
export function attachCommandOutputOwner(owner: CommandOutputOwner, outputs: readonly CommandOutputRecord[]): void {
	commandOutputOwner = owner;
	for (const { command, values, current } of outputs) {
		for (const value of values) recordCommandOutput(command, value);
		// An output pushed while the snapshot crossed is newer than the snapshot's.
		if (current && !ownerGrants.has(command)) grantOwnerOutput(command, current);
	}
	installCommandKeySource();
}

/** Worker: an output main recorded for an age-limited command; it replaces the one this thread held for it. */
export function receiveCommandOutput(command: string, grant: CommandOutputGrant): void {
	ownerRefusals.delete(command);
	grantOwnerOutput(command, grant);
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
		if (commandMaxAgeMs.has(command)) publishCommandOutput(command, result);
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

async function executeCommand(command: string): Promise<string | undefined> {
	const maxAgeMs = commandMaxAgeMs.get(command);
	// A worker's mirror reads an age-limited output through main, which runs it, while its gate says so.
	if (
		maxAgeMs !== undefined &&
		commandOutputOwner &&
		!ownerRefusals.has(command) &&
		commandReadsThroughOwner(command)
	) {
		const owned = await readThroughOwner(commandOutputOwner, command);
		if (owned) return owned.value;
	}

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
	if (isCommandConfigValue(valueConfig)) return await executeCommand(commandKey(valueConfig));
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

/** Clear all command state, the outputs this thread knows included. Exported for focused resolver tests. */
export function clearConfigValueCache(): void {
	// Runs in flight go first, so the invalidation keeps none of them.
	for (const command of commandInFlight.keys()) bumpCommandGeneration(command);
	commandInFlight.clear();
	invalidateAllCommandConfigs();
	commandOutputs = new Map();
	ownerGrants.clear();
	ownerReads.clear();
	ownerRefusals.clear();
}
