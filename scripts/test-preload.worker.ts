/**
 * Started as a Worker by test-preload.fixture.ts, from `Worker` and from `node:worker_threads`.
 * A Worker has a JavaScript realm of its own, which Bun starts from the environment Bun started
 * with. It reports what its own reads see, and what a child receives when the Worker spawns it
 * with the default environment.
 */
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { parentPort } from "node:worker_threads";
import { REPORT_ARGS, seen } from "./test-preload.report";

const cmd = [process.execPath, ...REPORT_ARGS];
const report = {
	processEnv: seen(process.env),
	bunEnv: seen(Bun.env),
	bunSpawn: await new Response(Bun.spawn(cmd, { stdout: "pipe" }).stdout).text(),
	bunSpawnSync: Bun.spawnSync(cmd).stdout.toString(),
	childProcess: nodeSpawnSync(process.execPath, REPORT_ARGS, { encoding: "utf8" }).stdout,
};
if (parentPort) parentPort.postMessage(report);
else postMessage(report);
