/**
 * The service board of `../../src/launch/services` keeps module state; this file starts from a board that follows no
 * daemon client yet.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";
import type { DaemonClient, DaemonOp } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { until } from "../fixtures/daemon-proc-harness";
import { useSessionHarness } from "../helpers/agent-session-8";

const harness = useSessionHarness();
const managers: AsyncJobManager[] = [];
afterEach(async () => {
	for (const jobs of managers.splice(0)) await jobs.dispose({ timeoutMs: 1000 });
});

function serviceUnit(key: string): UnitSnapshot {
	const now = Date.now();
	return {
		id: `${key}-id`,
		kind: "proc",
		scope: { kind: "project", dir: harness.cwd },
		key,
		label: key,
		generation: `${key}-gen-1`,
		state: "running",
		pids: [],
		createdAt: now,
		startedAt: now,
		restartCount: 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
		owner: "earlier-session",
	};
}

it("asks the daemon for its services with launch.enabled off, stays busy after a failed listing, and counts them once a retry lists them", async () => {
	const survivor = serviceUnit("survivor");
	let lists = 0;
	const request = async (operation: DaemonOp) => {
		if (operation.op !== "list") throw new Error(`unexpected daemon op ${operation.op}`);
		lists++;
		if (lists === 1) throw new Error("transient list failure");
		return { units: [survivor] };
	};
	const client = {
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onReconnect: () => () => {},
		onUnit: () => () => {},
		close() {},
		request,
	} as unknown as DaemonClient;
	vi.spyOn(daemonClient, "probeDaemon").mockResolvedValue(client);
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
	const jobs = new AsyncJobManager({});
	managers.push(jobs);
	const sessionManager = SessionManager.inMemory(harness.cwd);
	const runner = new ExtensionRunner([], new ExtensionRuntime(), harness.cwd, sessionManager, harness.modelRegistry);
	harness.create({
		sessionManager,
		// The session launches no services of its own; the actor still counts those an earlier process left running.
		settings: { "launch.enabled": false },
		config: { extensionRunner: runner, ownedAsyncJobManager: jobs, agentId: "Main" },
	});
	const ctx = runner.createContext();

	await until(() => (lists > 0 ? true : undefined), "the daemon's listing with launch.enabled off");
	// One turn of the event loop: the failed listing has settled, well before the retry's backoff ends. The service it
	// would have named can still be running.
	const turned = Promise.withResolvers<void>();
	setImmediate(turned.resolve);
	await turned.promise;
	expect(ctx.pendingWork().turnRunning).toBe(true);

	// The board lists again on its own; the retry waits out a short backoff on the real clock.
	const counted = await until(() => {
		const work = ctx.pendingWork();
		return work.backgroundJobs === 1 ? work : undefined;
	}, "the retried listing");
	expect(counted).toEqual({ turnRunning: false, backgroundJobs: 1, earliestWakeup: null });
	expect(lists).toBe(2);
});
