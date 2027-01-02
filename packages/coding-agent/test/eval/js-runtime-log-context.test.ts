import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disposeAllVmContexts,
	setJsEvalWorkerFactoriesForTests,
} from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { toolSession } from "../helpers/ucodingagen7";

let dir: TempDir | undefined;
let restoreFactories: (() => void) | undefined;
afterEach(async () => {
	restoreFactories?.();
	restoreFactories = undefined;
	await disposeAllVmContexts();
	logger.setTransports({ file: true });
	await dir?.remove();
	dir = undefined;
});

type Run = (sessionId: string, cwd: string) => Promise<{ exitCode: number | undefined }>;

/** Runs `body` with cells of sessions that share one eval key, and returns the records whose message starts with `prefix`. */
async function recordsOf(prefix: string, body: (run: Run, dir: string) => Promise<void>) {
	dir = TempDir.createSync("pi-js-log-context-");
	const logsDir = path.join(dir.path(), "logs");
	logger.setTransports({ console: false, file: logsDir });
	const key = `shared-${crypto.randomUUID()}`;
	const session = toolSession(process.cwd(), {
		settings: Settings.isolated({ "bash.direnv": "off", "bashInterceptor.enabled": false }),
	});
	await body(
		(sessionId, cwd) =>
			logger.withContext({ sessionId }, () =>
				executeJs('print("ok");', { cwd, sessionId: key, session, timeoutMs: 30_000 }),
			),
		dir.path(),
	);
	logger.flush();
	const [logName] = await fs.readdir(logsDir);
	return (await Bun.file(path.join(logsDir, logName)).text())
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as { message: string; sessionId?: string })
		.filter(record => record.message.startsWith(prefix));
}

it("names no session on records of a JS runtime shared across sessions", async () => {
	const records = await recordsOf("JS eval subprocess could not enter the session cwd", async (run, tmp) => {
		expect((await run("first", process.cwd())).exitCode).toBe(0);
		// The runtime cannot enter a cwd that is gone, so it sends a record of its own during the second session's run.
		expect((await run("second", path.join(tmp, "gone"))).exitCode).toBe(0);
	});
	expect(records).toHaveLength(1);
	expect(records[0].sessionId).toBeUndefined();
});

it("keeps the caller's session on the host's warning that the runtime's subprocess did not start", async () => {
	restoreFactories = setJsEvalWorkerFactoriesForTests({
		spawnProcess() {
			throw new Error("no subprocess");
		},
	});
	const records = await recordsOf("JS eval subprocess spawn failed", async run => {
		expect((await run("first", process.cwd())).exitCode).toBe(0);
	});
	expect(records).toHaveLength(1);
	expect(records[0].sessionId).toBe("first");
});
