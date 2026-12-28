/**
 * `omp gc` while a module's store (`OMP_SESSION_STORAGE=module`) keeps transcripts in Redis. Phases that work only on
 * session files on disk refuse, and the refusal names the store the person configured, not `session.storage: sql`.
 * Redis (`OMP_TEST_REDIS_URL`) is the store, under a key prefix of each case's own.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectGcErrors, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const REDIS_URL = process.env.OMP_TEST_REDIS_URL;
const REDIS_MODULE = path.join(import.meta.dir, "session", "second-writer-redis-module.ts");
const ENV_KEYS = [
	"OMP_SESSION_STORAGE",
	"OMP_SESSION_STORAGE_MODULE",
	"OMP_SESSION_SQL_DSN_FILE",
	"SECOND_WRITER_REDIS_URL",
	"SECOND_WRITER_REDIS_PREFIX",
] as const;

let root: string;
let settingsState: SettingsTestState | undefined;
let stdoutSpy: { mockRestore(): void } | undefined;
let envBefore: Record<string, string | undefined> = {};

beforeEach(async () => {
	settingsState = beginSettingsTest();
	envBefore = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-redis-"));
	stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(async () => {
	stdoutSpy?.mockRestore();
	stdoutSpy = undefined;
	for (const key of ENV_KEYS) {
		const value = envBefore[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	AgentStorage.close();
	await fs.rm(root, { recursive: true, force: true });
});

/** Point the configured store at Redis, through the module storage variable an operator sets. */
function configureRedis(): void {
	delete process.env.OMP_SESSION_SQL_DSN_FILE;
	process.env.OMP_SESSION_STORAGE = "module";
	process.env.OMP_SESSION_STORAGE_MODULE = REDIS_MODULE;
	process.env.SECOND_WRITER_REDIS_URL = REDIS_URL;
	process.env.SECOND_WRITER_REDIS_PREFIX = `omp-gc-redis:${crypto.randomUUID()}:`;
}

describe.skipIf(!REDIS_URL)("omp gc on Redis session storage", () => {
	test("--restore refuses, and names Redis storage rather than session.storage: sql", async () => {
		configureRedis();
		const result = await runGcCommand({ flags: { agentDir: root, restore: "some-archived-session", apply: true } });

		expect(result.restore).toBeUndefined();
		expect(result.refused).toEqual([
			{
				phase: "restore",
				requested: true,
				reason: expect.stringContaining("unavailable with Redis session storage (OMP_SESSION_STORAGE=module)"),
			},
		]);
		const reason = result.refused?.[0]?.reason ?? "";
		expect(reason).toContain("this store reads sessions from Redis keys");
		expect(reason).not.toContain("sql");
		expect(reason).not.toContain("database rows");
		expect(collectGcErrors(result)).toEqual([
			expect.stringContaining("restore: unavailable with Redis session storage"),
		]);
	});
});
