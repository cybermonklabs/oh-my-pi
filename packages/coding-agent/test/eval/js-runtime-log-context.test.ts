import { afterEach, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disposeAllVmContexts,
	setJsEvalWorkerFactoriesForTests,
} from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { logger } from "@oh-my-pi/pi-utils";
import { inSession, watchRecordContexts } from "../helpers/session-context-probe";
import { toolSession } from "../helpers/ucodingagen7";

let restoreFactories: (() => void) | undefined;
afterEach(async () => {
	restoreFactories?.();
	restoreFactories = undefined;
	await disposeAllVmContexts();
});

/** Runs cells of sessions that share one eval key. */
function sharedRuntime(): (sessionId: string, cwd: string) => Promise<{ exitCode: number | undefined }> {
	const key = `shared-${crypto.randomUUID()}`;
	const session = toolSession(process.cwd(), {
		settings: Settings.isolated({ "bash.direnv": "off", "bashInterceptor.enabled": false }),
	});
	return (sessionId, cwd) =>
		inSession(sessionId, () => executeJs('print("ok");', { cwd, sessionId: key, session, timeoutMs: 30_000 }));
}

it("writes the records of a JS runtime shared across sessions in no session's context", async () => {
	using watch = watchRecordContexts("JS eval subprocess could not enter the session cwd");
	const run = sharedRuntime();
	expect((await run("first", process.cwd())).exitCode).toBe(0);
	// The runtime cannot enter a cwd that is gone, so it sends a record of its own during the second session's run.
	expect((await run("second", path.join(os.tmpdir(), `gone-${crypto.randomUUID()}`))).exitCode).toBe(0);
	// Control: the probe sees each context when the caller writes the record itself.
	inSession("second", () => logger.warn("JS eval subprocess could not enter the session cwd (probe)"));
	expect(watch.seen).toEqual([{}, { log: "second", span: "second", owner: "second" }]);
});

it("keeps the caller's context on the host's warning that the runtime's subprocess did not start", async () => {
	restoreFactories = setJsEvalWorkerFactoriesForTests({
		spawnProcess() {
			throw new Error("no subprocess");
		},
	});
	using watch = watchRecordContexts("JS eval subprocess spawn failed");
	expect((await sharedRuntime()("first", process.cwd())).exitCode).toBe(0);
	expect(watch.seen).toEqual([{ log: "first", span: "first", owner: "first" }]);
});
