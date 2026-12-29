import { logger, startupChildShellEnv, startupEnv } from "@oh-my-pi/pi-utils";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { $ } from "bun";
import { Settings } from "../config/settings";
import {
	enumeratePythonRuntimes,
	filterEnv,
	type PythonRuntime,
	resolveExplicitPythonRuntime,
} from "../eval/py/runtime";
import { cfgEvalEnvPassthrough } from "../eval/settings";
import type { ToolSession } from "../tools";
import { cfgIdaInstall } from "./install";
import { cfgIdaPython } from "./settings";

/** Raised when no Python interpreter can load idalib (`ida_domain` + `idapro`). */
export class IdaUnavailableError extends ToolError {
	constructor(message: string) {
		super(message);
		this.name = "IdaUnavailableError";
	}
}

/** Interpreter and environment used to spawn IDA worker processes. */
export interface IdaRuntime {
	pythonPath: string;
	env: Record<string, string>;
}

const PROBE =
	"import importlib.util as u,sys;sys.exit(0 if u.find_spec('ida_domain') and u.find_spec('idapro') else 3)";

const runtimes = new Map<string, Promise<IdaRuntime>>();

/**
 * Resolve the Python interpreter that can import `ida_domain` and `idapro`, memoized by
 * interpreter, install directory, cwd, and filtered startup environment. Throws when IDA is disabled,
 * no install is found, or no interpreter qualifies.
 */
export async function resolveIdaRuntime(session: ToolSession): Promise<IdaRuntime> {
	const installDir = cfgIdaInstall.get(session.settings);
	if (!installDir) {
		throw new IdaUnavailableError("IDA unavailable: disabled (ida.enabled) or no IDA install with idalib found.");
	}
	const python = cfgIdaPython.get(session.settings)?.trim() || undefined;
	const settings = await Settings.init();
	const shell = settings.getShellConfig({ base: startupChildShellEnv, lookup: startupEnv });
	const baseEnv = filterEnv(shell.env, cfgEvalEnvPassthrough.get(settings));
	const key = new Bun.CryptoHasher("sha256")
		.update(JSON.stringify([python, installDir, session.cwd, baseEnv]))
		.digest("hex");
	const cached = runtimes.get(key);
	if (cached) return cached;
	const promise = probeIdaRuntime(python, installDir, session.cwd, baseEnv);
	runtimes.set(key, promise);
	promise.catch(() => {
		if (runtimes.get(key) === promise) runtimes.delete(key);
	});
	return promise;
}

async function probeIdaRuntime(
	python: string | undefined,
	installDir: string,
	cwd: string,
	baseEnv: Record<string, string | undefined>,
): Promise<IdaRuntime> {
	const candidates: PythonRuntime[] = python
		? [resolveExplicitPythonRuntime(python, cwd, baseEnv)]
		: enumeratePythonRuntimes(cwd, baseEnv, startupEnv);

	for (const candidate of candidates) {
		if (await probeCandidate(candidate)) return buildRuntime(candidate, installDir);
	}

	const paths = candidates.length > 0 ? candidates.map(c => c.pythonPath).join(", ") : "none";
	throw new IdaUnavailableError(
		`IDA unavailable: no Python interpreter can import ida_domain and idapro (tried: ${paths}). Install ida-domain into the Python targeted by IDA's idapyswitch, or set ida.python.`,
	);
}

async function probeCandidate(candidate: PythonRuntime): Promise<boolean> {
	try {
		const result = await $`${candidate.pythonPath} -c ${PROBE}`.env(candidate.env).quiet().nothrow();
		return result.exitCode === 0;
	} catch (error) {
		logger.debug("IDA python probe failed", { pythonPath: candidate.pythonPath, error });
		return false;
	}
}

function buildRuntime(candidate: PythonRuntime, installDir: string): IdaRuntime {
	const env: Record<string, string> = {};
	for (const key in candidate.env) {
		const value = candidate.env[key];
		if (typeof value === "string") env[key] = value;
	}
	env.PYTHONUNBUFFERED = "1";
	env.PYTHONIOENCODING = "utf-8";
	env.IDADIR = installDir;
	const idaUsr = startupEnv.IDAUSR;
	if (idaUsr) env.IDAUSR = idaUsr;
	return { pythonPath: candidate.pythonPath, env };
}
