/**
 * Subprocess-backed Python runner.
 *
 * Speaks NDJSON with `runner.py` over stdin/stdout. One subprocess per kernel
 * instance; sessions reuse a single subprocess across executions. Cancellation
 * writes `{"type":"interrupt","id":…}` naming the execution, then sends
 * `kill("SIGINT")`, which interrupts that cell with a `KeyboardInterrupt`.
 * Shutdown writes `{"type":"exit"}` and escalates to SIGTERM/SIGKILL on
 * timeout.
 */
import * as path from "node:path";
import { $env, $flag, isBunTestRuntime, logger, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { SessionEnvironment } from "@oh-my-pi/pi-utils/session-environment";
import type { Subprocess } from "bun";
import { Settings } from "../../config/settings";
import { withTimeoutSignal } from "../../utils/fetch-timeout";
import {
	BaseKernel,
	createAbortError,
	getRemainingTimeMs,
	type KernelExecuteOptions,
	type KernelExecuteResult,
	type KernelStartOptions,
	throwIfAborted,
} from "../kernel-base";
import { type BackendProbeOptions, probeCandidates } from "../probe";
import { stageRunnerScript } from "../runner-cache";
import type { ShadowPlan } from "../speculation/types";
import { PYTHON_PRELUDE } from "./prelude";
import RUNNER_SCRIPT from "./runner.py" with { type: "text" };
import {
	enumeratePythonRuntimes,
	type PythonRuntime,
	rebasePythonRuntime,
	resolveExplicitPythonRuntime,
	resolvePythonBaseEnv,
} from "./runtime";
import { hostHasInheritableConsole, shouldDetachKernel, shouldHideKernelWindow } from "./spawn-options";
import type { PythonToolRequest } from "./executor";

export type {
	KernelExecuteOptions,
	KernelExecuteResult,
	KernelRuntimeEnv,
	KernelShutdownOptions,
	KernelShutdownResult,
} from "../kernel-base";

const TRACE_IPC = $flag("PI_PYTHON_IPC_TRACE");

const SHUTDOWN_GRACE_MS = 1_000;
const STARTUP_TIMEOUT_MS = 10_000;
// How long to wait after SIGINT for the runner to emit `done`. If the cell is
// stuck in code that ignores Python signals (e.g. a C extension holding the
// GIL), we escalate to a full subprocess shutdown so the host queue unblocks
// instead of hanging the session forever. The grace window is intentionally
// generous: a clean interrupt is far preferable to losing the persistent
// kernel's state, so we only kill as a last-resort recovery path.
const INTERRUPT_ESCALATION_MS = 5_000;
/** Bounds interrupt escalation plus the three shutdown grace windows before ACP abandons a session. */
export const PYTHON_KERNEL_CANCEL_BUDGET_MS = INTERRUPT_ESCALATION_MS + 3 * SHUTDOWN_GRACE_MS;

const PYTHON_RESERVED_PRELUDE_EXPORTS: Record<string, true> = {
	__omp_tools__: true,
	_omp_prelude: true,
	AgentHandle: true,
	CompletionHandle: true,
	JudgmentBatch: true,
	JudgmentItem: true,
	WorkPool: true,
	agent: true,
	budget: true,
	completion: true,
	env: true,
	judge: true,
	judge_batch: true,
	log: true,
	output: true,
	phase: true,
	read: true,
	tool: true,
	wait: true,
	workpool: true,
	write: true,
};

export interface PythonKernelAvailability {
	ok: boolean;
	pythonPath?: string;
	reason?: string;
	/**
	 * The probed-working runtime, when one was found. Its `env` is the one in force at probe time;
	 * a kernel start rebuilds it from the current shell config.
	 */
	runtime?: PythonRuntime;
	/** Cancellation or an exhausted probe budget does not establish runtime unavailability. */
	transient?: boolean;
}

export interface PythonPreludeSource {
	name: string;
	exports: string[];
	source: string;
}

export interface PythonShadowSnapshot {
	revision: number;
	values: Readonly<Record<string, unknown>>;
	digest: string;
}

export interface PythonShadowPlan extends ShadowPlan {
	snapshot: PythonShadowSnapshot;
}

interface PythonKernelExecuteOptions extends KernelExecuteOptions {
	expectedShadowRevision?: number;
	expectedShadowDigest?: string;
}

interface PythonProbeOptions extends BackendProbeOptions {
	forceProbe?: boolean;
	settings?: Settings;
	shellEnvironment?: SessionEnvironment;
}

// Retain definitive results for synchronous capability advertisement. Execution
// reuses only successes: failed probes are retried on an explicit invocation, so
// installing Python mid-session remains discoverable without restarting.
// Only the interpreter choice is reused: PythonKernel.start rebuilds the
// environment, so a shell-config refresh (a session switch) reaches new kernels.
const availabilityCache = new Map<string, PythonKernelAvailability>();

function availabilityKey(cwd: string, interpreter?: string, env: NodeJS.ProcessEnv = $env): string {
	return [
		path.resolve(cwd),
		interpreter ?? "",
		env.PATH,
		env.VIRTUAL_ENV,
		env.CONDA_PREFIX,
		env.HOME,
		env.PYTHONPATH,
		env.LD_LIBRARY_PATH,
	].join("\0");
}

/** Read the last definitive probe without spawning or awaiting interpreter discovery. */
export function getCachedPythonKernelAvailability(
	cwd: string,
	interpreter?: string,
): PythonKernelAvailability | undefined {
	return availabilityCache.get(availabilityKey(cwd, interpreter));
}

export async function checkPythonKernelAvailability(
	cwd: string,
	interpreter?: string,
	options?: PythonProbeOptions,
): Promise<PythonKernelAvailability> {
	if (!options?.forceProbe && (isBunTestRuntime() || $flag("PI_PYTHON_SKIP_CHECK"))) {
		return { ok: true };
	}
	return probePythonKernelAvailabilityCached(cwd, interpreter, options);
}

/** {@link probePythonKernelAvailability} through the availability cache; `forceProbe` bypasses the cache read. */
async function probePythonKernelAvailabilityCached(
	cwd: string,
	interpreter?: string,
	options?: PythonProbeOptions,
): Promise<PythonKernelAvailability> {
	const resolvedCwd = path.resolve(cwd);
	const settings = options?.settings ?? (await Settings.init());
	const baseEnv = resolvePythonBaseEnv(settings, options?.shellEnvironment);
	const key = availabilityKey(resolvedCwd, interpreter, baseEnv);
	const cached = availabilityCache.get(key);
	if (!options?.forceProbe && cached?.ok) return cached;
	// Probe controls belong to one caller. Do not share an in-flight promise:
	// aborting one eval must not cancel a concurrent session's availability check.
	const result = await probePythonKernelAvailability(resolvedCwd, baseEnv, interpreter, options);
	if (!result.transient && !options?.signal?.aborted) availabilityCache.set(key, result);
	return result;
}

/** Aborts on the caller's signal or at its deadline, whichever comes first; undefined when it gives neither. */
function startAbortSignal(options: KernelStartOptions): AbortSignal | undefined {
	const remainingMs = getRemainingTimeMs(options.deadlineMs);
	return remainingMs === undefined ? options.signal : withTimeoutSignal(Math.max(1, remainingMs), options.signal);
}

async function probePythonKernelAvailability(
	cwd: string,
	baseEnv: Record<string, string | undefined>,
	interpreter?: string,
	probeOpts?: BackendProbeOptions,
): Promise<PythonKernelAvailability> {
	try {
		const runtimes = interpreter
			? [resolveExplicitPythonRuntime(interpreter, cwd, baseEnv)]
			: enumeratePythonRuntimes(cwd, baseEnv);
		if (runtimes.length === 0) {
			return { ok: false, reason: "Python executable not found on PATH" };
		}
		const result = await probeCandidates(
			runtimes.map(runtime => ({
				command: [runtime.pythonPath, "-c", "import sys;sys.exit(0)"],
				env: runtime.env,
				label: runtime.pythonPath,
			})),
			{ cwd, signal: probeOpts?.signal, timeoutMs: probeOpts?.timeoutMs },
		);
		if (result.ok) {
			const runtime = runtimes[result.index];
			return { ok: true, pythonPath: runtime.pythonPath, runtime };
		}
		if (result.aborted) {
			return {
				ok: false,
				pythonPath: runtimes[0].pythonPath,
				reason: "Python availability probe was cancelled.",
				transient: true,
			};
		}
		return {
			ok: false,
			pythonPath: runtimes[0].pythonPath,
			reason: `No working Python interpreter found. Tried: ${result.failures.join("; ")}`,
			...(result.timedOut ? { transient: true } : {}),
		};
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err), transient: true };
	}
}

export class PythonKernel extends BaseKernel<PythonKernelExecuteOptions> {
	#installedPreludes = new Map<string, PythonPreludeSource>();

	/** @param pythonPath Interpreter executable this kernel runs on; reported as the runtime in eval state. */
	private constructor(
		id: string,
		readonly pythonPath: string,
	) {
		super(id, {
			languageName: "Python",
			traceIpc: TRACE_IPC,
			exitPayload: JSON.stringify({ type: "exit" }),
			interruptPayload: msgId => JSON.stringify({ type: "interrupt", id: msgId }),
			interruptEscalationMs: INTERRUPT_ESCALATION_MS,
			shutdownGraceMs: SHUTDOWN_GRACE_MS,
			buildPayload: (code, msgId, opts) =>
				JSON.stringify({
					id: msgId,
					code,
					cwd: opts?.cwd,
					filename: opts?.filename,
					env: opts?.env,
					silent: opts?.silent ?? false,
					storeHistory: opts?.storeHistory ?? !(opts?.silent ?? false),
					expectedShadowRevision: opts?.expectedShadowRevision,
					expectedShadowDigest: opts?.expectedShadowDigest,
				}),
		});
	}

	/** Describe or invoke a tool defined in this retained Python kernel; cancelling it cancels an async tool's coroutine. */
	async invokeTool(request: PythonToolRequest, options?: KernelExecuteOptions): Promise<KernelExecuteResult> {
		const id = options?.id ?? Snowflake.next();
		return await this.submitRequest(
			id,
			JSON.stringify({ type: "tool", id, ...request }),
			options,
			JSON.stringify({ type: "tool_cancel", id }),
		);
	}

	/** Synchronize enabled capability snippets before the next user cell. */
	async syncPreludes(
		preludes: readonly PythonPreludeSource[],
		signal: AbortSignal | undefined,
		timeoutMs: number,
	): Promise<void> {
		const desired = new Map<string, PythonPreludeSource>();
		const exportOwners = new Map<string, string>();
		for (const prelude of preludes) {
			if (desired.has(prelude.name)) throw new Error(`Duplicate eval prelude name: ${prelude.name}`);
			for (const name of prelude.exports) {
				if (Object.hasOwn(PYTHON_RESERVED_PRELUDE_EXPORTS, name)) {
					throw new Error(`Eval prelude ${prelude.name} cannot replace reserved global ${name}`);
				}
				const owner = exportOwners.get(name);
				if (owner) throw new Error(`Eval preludes ${owner} and ${prelude.name} both export ${name}`);
				exportOwners.set(name, prelude.name);
			}
			desired.set(prelude.name, prelude);
		}

		const removedExports: string[] = [];
		const changed: PythonPreludeSource[] = [];
		for (const [name, installed] of this.#installedPreludes) {
			const next = desired.get(name);
			if (
				next &&
				next.source === installed.source &&
				next.exports.length === installed.exports.length &&
				next.exports.every((value, index) => value === installed.exports[index])
			) {
				continue;
			}
			removedExports.push(...installed.exports);
		}
		for (const [name, prelude] of desired) {
			const installed = this.#installedPreludes.get(name);
			if (
				installed &&
				prelude.source === installed.source &&
				prelude.exports.length === installed.exports.length &&
				prelude.exports.every((value, index) => value === installed.exports[index])
			) {
				continue;
			}
			changed.push(prelude);
		}
		if (removedExports.length === 0 && changed.length === 0) return;

		const source: string[] = [];
		if (removedExports.length > 0) {
			source.push(
				`for __omp_export in ${JSON.stringify(removedExports)}:\n    globals().pop(__omp_export, None)`,
				'globals().pop("__omp_export", None)',
			);
		}
		for (const prelude of changed) source.push(prelude.source);
		await this.executeWithBudget(source.join("\n"), signal, timeoutMs, "Python eval prelude sync");

		this.#installedPreludes.clear();
		for (const [name, prelude] of desired) {
			this.#installedPreludes.set(name, {
				name,
				exports: [...prelude.exports],
				source: prelude.source,
			});
		}
	}

	static async start(options: KernelStartOptions & PythonProbeOptions): Promise<PythonKernel> {
		const availability = await logger.time(
			"PythonKernel.start:availabilityCheck",
			checkPythonKernelAvailability,
			options.cwd,
			options.interpreter,
			{ settings: options.settings, shellEnvironment: options.shellEnvironment },
		);
		if (!availability.ok) {
			throw new Error(availability.reason ?? "Python kernel unavailable");
		}

		// Only reuse the selected interpreter from the probe. Build the actual
		// spawn environment from the session starting the kernel.
		const baseEnv = resolvePythonBaseEnv(options.settings ?? (await Settings.init()), options.shellEnvironment);
		let runtime: PythonRuntime;
		if (availability.runtime) {
			runtime = rebasePythonRuntime(availability.runtime, baseEnv);
		} else if (options.interpreter) {
			runtime = resolveExplicitPythonRuntime(options.interpreter, options.cwd, baseEnv);
		} else {
			const found = enumeratePythonRuntimes(options.cwd, baseEnv);
			if (found.length === 0) throw new Error("Python executable not found on PATH");
			if (found.length === 1) {
				// Nothing to choose between: the kernel's own exit reports a broken interpreter.
				runtime = found[0];
			} else {
				// The availability check was skipped (test runtime, PI_PYTHON_SKIP_CHECK). Start the first
				// candidate that runs, as a checked start does, not merely the first one found: a
				// version-manager shim with no version selected must not shadow a working interpreter.
				// The probe stops at the caller's signal or deadline, as the rest of the start does.
				const signal = startAbortSignal(options);
				const probed = await probePythonKernelAvailabilityCached(options.cwd, undefined, { ...options, signal });
				throwIfAborted(signal, "Python kernel start");
				if (!probed.ok || !probed.runtime) throw new Error(probed.reason ?? "Python kernel unavailable");
				runtime = rebasePythonRuntime(probed.runtime, baseEnv);
			}
		}
		const spawnEnv: Record<string, string> = {};
		for (const [key, value] of Object.entries(runtime.env)) {
			if (typeof value === "string") spawnEnv[key] = value;
		}
		for (const [key, value] of Object.entries(options.env ?? {})) {
			if (typeof value === "string") spawnEnv[key] = value;
		}
		spawnEnv.PYTHONUNBUFFERED = "1";
		spawnEnv.PYTHONIOENCODING = "utf-8";

		const scriptPath = await stageRunnerScript("omp-python-runner", "py", RUNNER_SCRIPT);
		const kernel = new PythonKernel(Snowflake.next(), runtime.pythonPath);

		const startup = { signal: options.signal, deadlineMs: options.deadlineMs };
		const startupBudget = Math.min(getRemainingTimeMs(startup.deadlineMs) ?? STARTUP_TIMEOUT_MS, STARTUP_TIMEOUT_MS);
		// The launch is bounded as each startup step is, by the caller's signal and the startup budget, armed before
		// the spawn: a launcher that stalls before the interpreter runs is ended, and nothing is started in its place.
		const launch = new AbortController();
		const onAbort = () => launch.abort(startup.signal?.reason);
		if (startup.signal?.aborted) onAbort();
		else startup.signal?.addEventListener("abort", onAbort, { once: true });
		const launchTimer = setTimeout(
			() => launch.abort(createAbortError("TimeoutError", "Python kernel launch timed out")),
			startupBudget,
		);
		let proc: Subprocess<"pipe", "pipe", "pipe">;
		try {
			// A tool process, from Python's startup on: its `sitecustomize` and what it starts run with the OOM
			// adjustment and the nice value of tool processes.
			proc = await ptree.spawnToolProcess(
				[runtime.pythonPath, "-u", scriptPath],
				{
					cwd: options.cwd,
					detached: shouldDetachKernel(process.platform),
					env: spawnEnv,
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
					windowsHide: shouldHideKernelWindow({
						platform: process.platform,
						hostHasInheritableConsole: hostHasInheritableConsole(),
					}),
				},
				{ signal: launch.signal },
			);
		} finally {
			clearTimeout(launchTimer);
			startup.signal?.removeEventListener("abort", onAbort);
		}

		kernel.setProcess(proc);

		try {
			const initScript = buildInitScript(options.cwd, options.env);
			await kernel.executeWithBudget(initScript, startup.signal, startupBudget, "Python kernel init");
			await kernel.executeWithBudget(PYTHON_PRELUDE, startup.signal, startupBudget, "Python kernel prelude");
			return kernel;
		} catch (err) {
			await kernel.shutdown({ timeoutMs: SHUTDOWN_GRACE_MS }).catch(() => {});
			throw err;
		}
	}

	/**
	 * Captures the runner's JSON-safe user namespace only when no Python cell is
	 * executing. Ineligible or malformed responses deliberately fall back.
	 */
	async snapshotUserNamespace(timeoutMs?: number): Promise<PythonShadowSnapshot | null> {
		const id = Snowflake.next();
		const frame = await this.requestControl(JSON.stringify({ type: "shadow_snapshot", id }), id, timeoutMs);
		if (
			frame.type !== "shadow_snapshot" ||
			frame.eligible !== true ||
			typeof frame.revision !== "number" ||
			typeof frame.digest !== "string"
		) {
			return null;
		}
		return { revision: frame.revision, digest: frame.digest, values: Object.freeze(frame.values ?? {}) };
	}

	/** Projects a candidate against an already-running, idle Python kernel. */
	async shadowPlan(code: string, timeoutMs?: number): Promise<PythonShadowPlan | null> {
		const id = Snowflake.next();
		const frame = await this.requestControl(JSON.stringify({ type: "shadow_plan", id, code }), id, timeoutMs);
		if (
			frame.type !== "shadow_plan" ||
			frame.eligible !== true ||
			typeof frame.revision !== "number" ||
			typeof frame.digest !== "string" ||
			!Array.isArray(frame.operations)
		) {
			return null;
		}
		return {
			snapshot: { revision: frame.revision, digest: frame.digest, values: Object.freeze(frame.values ?? {}) },
			operations: frame.operations,
			...(frame.controls && frame.controls.length > 0 ? { controls: frame.controls } : {}),
			...(frame.barrier ? { barrier: frame.barrier } : {}),
		};
	}

	/** Atomically starts a cell only if its retained shadow snapshot is still current. */
	async executeIfSnapshotMatches(
		code: string,
		snapshot: Pick<PythonShadowSnapshot, "revision" | "digest">,
		options?: KernelExecuteOptions,
	): Promise<KernelExecuteResult | null> {
		const result = await this.execute(code, {
			...options,
			expectedShadowRevision: snapshot.revision,
			expectedShadowDigest: snapshot.digest,
		});
		return result.admissionRejected ? null : result;
	}
}

function buildInitScript(cwd: string, env?: Record<string, string | undefined>): string {
	const envEntries = Object.entries(env ?? {}).filter(([, value]) => value !== undefined);
	const envPayload = Object.fromEntries(envEntries);
	return [
		"import os, sys",
		`__omp_cwd = ${JSON.stringify(cwd)}`,
		"os.chdir(__omp_cwd)",
		`__omp_env = ${JSON.stringify(envPayload)}`,
		"for __omp_key, __omp_val in __omp_env.items():\n    os.environ[__omp_key] = __omp_val",
		"if __omp_cwd not in sys.path:\n    sys.path.insert(0, __omp_cwd)",
	].join("\n");
}
