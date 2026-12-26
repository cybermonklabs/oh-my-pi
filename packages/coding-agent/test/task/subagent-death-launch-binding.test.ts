/**
 * Probe for the watch's launch/subagent binding (`watchSubagentRunDeath(id)`): the
 * subagent a launch answers for is the one it was opened for, never one a record names.
 *
 * The row writes a death record carrying THIS launch's token under ANOTHER subagent's id, and
 * asserts the record really reached the log, so it cannot pass because nothing was written.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logSubagentRunDeath, watchSubagentRunDeath } from "@oh-my-pi/pi-coding-agent/task/run-death";
import { __resetDirsFromEnvForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const DEATH_MESSAGE = "Subagent run ended on an error";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let tmp: TempDir;
let savedEnv: Record<string, string | undefined> = {};
let logDir = "";

function restoreEnvValue(key: string, value: string | undefined): void {
	for (const env of [process.env, Bun.env]) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}

beforeEach(() => {
	tmp = TempDir.createSync("@omp-probe-launch-id-");
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	const home = tmp.join("home");
	fsSync.mkdirSync(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	logDir = tmp.join("logs");
	logger.setTransports({ console: false, file: logDir });
});

afterEach(() => {
	logger.setTransports({ console: false, file: true });
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	tmp[Symbol.dispose]?.();
});

/** Every death record in the file the log pathname names, as `{ id, launch }`. */
function deathRecordsOnDisk(): Array<{ id: unknown; launch: unknown }> {
	logger.flush();
	const file = logger.activeLogPath();
	if (file === undefined) return [];
	return fsSync
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line.length > 0)
		.map(line => {
			try {
				return JSON.parse(line) as Record<string, unknown>;
			} catch {
				return {};
			}
		})
		.filter(record => record.message === DEATH_MESSAGE)
		.map(record => ({ id: record.id, launch: record.launch }));
}

function death(id: string, launch: string): void {
	logSubagentRunDeath({
		id,
		agent: "task",
		stage: "worker-lost",
		launch,
		transcript: "unknown",
		error: `Subagent worker 1 exited mid-run: worker is gone (${id})`,
		durationMs: 1,
	});
}

it("a death record carrying this launch's token under another subagent's id does not name it", () => {
	const mine = watchSubagentRunDeath("Mine");
	try {
		death("Other", mine.token);

		// The foreign record is on disk, whole and under this launch's token: the row cannot
		// pass because nothing was written.
		expect(deathRecordsOnDisk()).toEqual([{ id: "Other", launch: mine.token }]);
		expect(mine.named).toBe(false);

		// CONTROL: the same reading says `true` the moment this launch's OWN subagent is named,
		// so the `false` above is a binding and not an instrument that cannot answer.
		death("Mine", mine.token);
		expect(deathRecordsOnDisk()).toEqual([
			{ id: "Other", launch: mine.token },
			{ id: "Mine", launch: mine.token },
		]);
		expect(mine.named).toBe(true);
	} finally {
		mine.close();
	}
});
