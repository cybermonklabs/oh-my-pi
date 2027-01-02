/**
 * A subagent worker thread keeps its own copy of the environment and of the daemon switch from when it
 * started. When the main thread turns the daemon off, a worker that already runs turns it off too.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { daemonDisabled } from "../../src/daemon/paths";
import { DAEMON_ENABLED_ENV } from "../../src/daemon/protocol";
import type { MainThreadLink } from "../../src/thread/protocol";
import type { WorkerPeer } from "../../src/thread/services";
import { settingsThreadService } from "../../src/thread/services/settings";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";
import { spawnLinkedWorker } from "../helpers/t-coding-agen-34";

type Probe = (op: string, ...args: unknown[]) => Promise<unknown>;

const inherited = process.env[DAEMON_ENABLED_ENV];
let worker: Worker | undefined;
let peer: WorkerPeer | undefined;
let testState: SettingsTestState | undefined;
let tmp = "";

beforeEach(() => {
	testState = beginSettingsTest();
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-daemon-off-worker-"));
	delete process.env[DAEMON_ENABLED_ENV];
});

afterEach(() => {
	if (peer) {
		settingsThreadService.onWorkerExit?.(peer, "test end");
		peer.link.close("test end");
	}
	peer = undefined;
	worker?.terminate();
	worker = undefined;
	restoreSettingsTestState(testState);
	fs.rmSync(tmp, { recursive: true, force: true });
	if (inherited === undefined) delete process.env[DAEMON_ENABLED_ENV];
	else process.env[DAEMON_ENABLED_ENV] = inherited;
});

async function startWorker(): Promise<Probe> {
	const spawned = await spawnLinkedWorker(
		new URL("../fixtures/settings-mirror-worker.ts", import.meta.url),
		"main↔w1",
	);
	worker = spawned.worker;
	const link: MainThreadLink = spawned.link;
	link.handle("ping", nonce => nonce);
	peer = { threadId: "w1", link };
	settingsThreadService.installMain?.(peer);
	let probe: Probe | undefined;
	await link.call("boot", {
		settings: settingsThreadService.globals?.(peer),
		probe: (registered: Probe) => {
			probe = registered;
		},
	});
	if (!probe) throw new Error("fixture did not register its probe");
	return probe;
}

test("a worker that runs while the main thread loads an off project turns the daemon off too", async () => {
	const cwd = path.join(tmp, "on");
	const offProject = path.join(tmp, "off");
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(path.join(offProject, ".omp"), { recursive: true });
	fs.writeFileSync(path.join(offProject, ".omp", "config.yml"), JSON.stringify({ daemon: { enabled: false } }));
	await Settings.init({ inMemory: true, cwd, agentDir });
	const probe = await startWorker();
	expect({ main: daemonDisabled(), worker: await probe("daemonOff") }).toEqual({ main: false, worker: false });

	await Settings.loadReadOnly({ cwd: offProject, agentDir });
	await Promise.resolve();
	expect({ main: daemonDisabled(), worker: await probe("daemonOff") }).toEqual({ main: true, worker: true });
});
