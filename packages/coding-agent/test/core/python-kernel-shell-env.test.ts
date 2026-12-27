/**
 * A Python eval kernel takes its environment from the shell config when it starts.
 * Variables an extension exports, and `eval.envPassthrough` admits, reach the kernel,
 * and a kernel started after a shell-config refresh (as after a session switch) sees the
 * refreshed values rather than the ones the first availability probe captured.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as probe from "@oh-my-pi/pi-coding-agent/eval/probe";
import { executePythonWithKernel } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import * as pythonRuntime from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import * as piUtils from "@oh-my-pi/pi-utils";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests, refreshShellConfigCache } from "@oh-my-pi/pi-utils/procmgr";

const PYTHON = Bun.env.PYTHON ?? $which("python3") ?? $which("python");
const KEYS = ["ALPHA_HOST", "ALPHA_SESSION_ID", "ALPHA_URL", "BETA_CONFIG_FILE"] as const;
const SAVED_KEYS = [...KEYS, "PI_PYTHON_SKIP_CHECK"] as const;
const READ_KEYS = `import json, os; print(json.dumps({key: os.environ.get(key) for key in ${JSON.stringify(KEYS)}}))`;

describe.skipIf(!PYTHON)("Python kernel environment from the shell config", () => {
	let tempDir: TempDir;
	let saved: Record<string, string | undefined> = {};

	beforeEach(async () => {
		tempDir = TempDir.createSync("@python-kernel-shell-env-");
		saved = Object.fromEntries(SAVED_KEYS.map(key => [key, process.env[key]]));
		// Run the real availability probe: its cached result is what a later kernel start reuses.
		delete process.env.PI_PYTHON_SKIP_CHECK;
		vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { "eval.envPassthrough.prefixes": ["ALPHA_", "BETA_"] },
		});
		process.env.ALPHA_HOST = "omp";
		process.env.ALPHA_SESSION_ID = "ses_first";
		process.env.ALPHA_URL = "https://example.test";
		process.env.BETA_CONFIG_FILE = tempDir.join("beta.json");
		refreshShellConfigCache();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const key of SAVED_KEYS) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		__resetShellConfigCacheForTests();
		resetSettingsForTest();
		tempDir.removeSync();
	});

	async function readKernelEnv(
		options: { interpreter?: string } = { interpreter: PYTHON ?? undefined },
	): Promise<Record<string, string | null>> {
		const kernel = await PythonKernel.start({ cwd: tempDir.path(), ...options });
		try {
			const result = await executePythonWithKernel(kernel, READ_KEYS);
			expect(result.exitCode).toBe(0);
			return JSON.parse(result.output.trim());
		} finally {
			await kernel.shutdown();
		}
	}

	it("passes the configured prefixed variables the shell config carries", async () => {
		expect(await readKernelEnv()).toEqual({
			ALPHA_HOST: "omp",
			ALPHA_SESSION_ID: "ses_first",
			ALPHA_URL: "https://example.test",
			BETA_CONFIG_FILE: tempDir.join("beta.json"),
		});
	}, 30_000);

	it("gives a kernel started after a shell-config refresh the refreshed session id", async () => {
		expect((await readKernelEnv()).ALPHA_SESSION_ID).toBe("ses_first");

		// A session switch: the extension exports the new id and the runner refreshes the shell config.
		process.env.ALPHA_SESSION_ID = "ses_second";
		refreshShellConfigCache();

		expect((await readKernelEnv()).ALPHA_SESSION_ID).toBe("ses_second");
	}, 30_000);

	it.each([
		["availability probing", false],
		["multi-interpreter probing after a skipped availability check", true],
	] as const)(
		"uses refreshed session values when the shell config changes during %s",
		async (_phase, skipAvailabilityCheck) => {
			if (skipAvailabilityCheck) {
				process.env.PI_PYTHON_SKIP_CHECK = "1";
				vi.spyOn(pythonRuntime, "enumeratePythonRuntimes").mockImplementation((cwd, baseEnv) => {
					const runtime = pythonRuntime.resolveExplicitPythonRuntime(PYTHON!, cwd, baseEnv);
					// Both candidates use the installed Python so this branch needs no second installation.
					return [runtime, { ...runtime, env: { ...runtime.env } }];
				});
			}

			const probeCandidates = probe.probeCandidates;
			vi.spyOn(probe, "probeCandidates").mockImplementationOnce(async (candidates, options) => {
				const result = await probeCandidates(candidates, options);
				expect(candidates[0].env.ALPHA_SESSION_ID).toBe("ses_first");
				// Refresh before the awaited probe returns, after it captured the old environment.
				process.env.ALPHA_SESSION_ID = "ses_second";
				refreshShellConfigCache();
				return result;
			});

			const options = skipAvailabilityCheck ? {} : { interpreter: PYTHON ?? undefined };
			expect((await readKernelEnv(options)).ALPHA_SESSION_ID).toBe("ses_second");
		},
		30_000,
	);
});
