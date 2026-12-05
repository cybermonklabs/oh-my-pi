/**
 * A service's ready wait against a daemon that stands in for one from before `launchTimeoutMs`, when the start
 * replaces a running service that takes the daemon its whole 2 s grace to stop.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { canonicalProjectDir, daemonClient } from "../../src/daemon/client";
import { type DaemonClient, type DaemonOp, type DaemonResult, projectScope } from "../../src/daemon/protocol";
import { startService } from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

/** A timer may fire a fraction of a millisecond before the monotonic deadline it was armed for. */
const TIMER_SLACK_MS = 25;
/** How long past its length a wait may end on a loaded machine before it counts as held by the step. */
const LOAD_SLACK_MS = 10_000;
const READY_TIMEOUT_MS = 1_000;
/** How long the daemon takes to stop a service that ignores SIGTERM before it launches the one replacing it. */
const REPLACE_TEARDOWN_MS = 2_000;

let harness: IsolatedDaemon;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await harness.dispose();
});

/** A session whose services this process starts on the daemon `daemonClient()` reaches. */
async function serviceSession(): Promise<ToolSession> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-clock-step-"));
	cleanups.push(() => fs.rm(cwd, { recursive: true, force: true }));
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getSessionId: () => "clock-step",
		settings: Settings.isolated({ "launch.enabled": true }),
	};
}

type WaitOp = Extract<DaemonOp, { op: "wait" }>;

/** What {@link watchWaits} saw: when the open's reply came, the last `wait` as it was written, and when it ended. */
interface SeenWaits {
	openRepliedAt?: number;
	written?: WaitOp;
	waitEndedAt?: number;
}

/**
 * Spy on `client.request`, recording each `wait` as it is written, once the client's `prepare` has built it. With
 * `older`, the daemon stands in for one from before `launchTimeoutMs`: the field is left out of each `wait`.
 * `beforeWait` runs before a `wait` is handed to the client.
 */
function watchWaits(
	client: DaemonClient,
	{ older = false, beforeWait }: { older?: boolean; beforeWait?: () => Promise<void> } = {},
): SeenWaits {
	const seen: SeenWaits = {};
	const send = client.request.bind(client);
	vi.spyOn(client, "request").mockImplementation(
		async <O extends DaemonOp>(
			operation: O,
			signal?: AbortSignal,
			prepare?: (operation: O) => O,
		): Promise<DaemonResult<O["op"]>> => {
			if (operation.op !== "wait") {
				const result = await send(operation, signal, prepare);
				if (operation.op === "open") seen.openRepliedAt ??= performance.now();
				return result;
			}
			await beforeWait?.();
			const written = (wait: O): O => {
				const sent: O = older ? { ...wait, launchTimeoutMs: undefined } : wait;
				seen.written = sent as WaitOp;
				return sent;
			};
			const waited = await send(written(operation), signal, prepare && (wait => written(prepare(wait))));
			seen.waitEndedAt = performance.now();
			return waited;
		},
	);
	return seen;
}

describe.skipIf(process.platform === "win32")("a service's ready wait across clocks", () => {
	it("gives an older daemon the whole timeout from the open's reply, after it stops the service the open replaces", async () => {
		const session = await serviceSession();
		const client = await daemonClient();
		harness.track(client.welcome.daemon.pid);
		// The service the start replaces ignores SIGTERM: the daemon's stop waits out its whole grace, then kills it.
		const { unit: replaced } = await client.request({
			op: "open",
			kind: "proc",
			scope: projectScope(await canonicalProjectDir(session.cwd)),
			key: "replaced",
			proc: {
				application: "/bin/sh",
				args: ["-c", "trap '' TERM; echo up; exec sleep 30"],
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				cwd: session.cwd,
				pty: false,
				ready: { log: "^up$", timeoutMs: LOAD_SLACK_MS },
			},
			policy: { hold: "persist", restart: "no", survive: "none" },
			lease: false,
		});
		harness.track(...replaced.pids);
		const seen = watchWaits(client, { older: true });
		const abort = new AbortController();
		cleanups.push(() => abort.abort());

		const limitMs = REPLACE_TEARDOWN_MS + READY_TIMEOUT_MS + LOAD_SLACK_MS;
		const startedAt = performance.now();
		const started = await withTimeout(
			startService(
				session,
				{
					name: "replaced",
					command: "echo ready; exec sleep 30",
					pty: false,
					ready: { log: "^ready$", timeout: READY_TIMEOUT_MS / 1_000 },
				},
				abort.signal,
				// Never fires: it only has the client wait for readiness itself, after the launch.
				new AbortController().signal,
			),
			limitMs,
			`the ready wait still pending after ${limitMs}ms`,
		);
		harness.track(...started.daemon.pids);
		// The replacement launched only once the stop had waited out its grace.
		expect((seen.openRepliedAt ?? 0) - startedAt).toBeGreaterThanOrEqual(REPLACE_TEARDOWN_MS - TIMER_SLACK_MS);
		// None of the timeout went on the stop: the replacement, just launched, had all of it to be ready.
		expect(started.readyTimedOut).toBe(false);
		expect(started.daemon.readyAt).toBeDefined();
	});
});
