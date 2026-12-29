// Integration tests of what a client hears while the broker retires a service that does not go quietly. The broker
// owns one lifecycle operation per service name: a request gets that operation's result, or a `pending` answer with
// its id and phase, and the name stays reserved until the retired generation is confirmed gone and its log and
// metadata are written. So a stop the broker is still running answers with the phase it reached, never with a
// failure, and a replacement launches only after the old group has gone. Before this, the client allowed a start its
// ready timeout and 5 s and a stop its grace and 5 s, gave up with "Daemon start request timed out" (or "stop") while
// the broker was still stopping, and the broker's stop could return while the record was `stopping`, so the
// replacement launched over a process that was still running.
//
// The services here ignore TERM, and the native terminate is held (`spyOnTerminate`) as a process the kernel holds
// past its KILL would hold it: the call spends its whole grace and its whole hard wait and reports the tree not
// ended. The delays are the behaviour under test, not a guess at how long something takes: a fake clock would move
// the client's deadline with them (a timer of the same loop, `client.ts`), and neither side would be tested.
import { expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, type ProcessTerminateOptions } from "@oh-my-pi/pi-natives";
import { TERMINAL_STATES } from "@oh-my-pi/pi-tui/apps/ps-data";
import { type DaemonSnapshot } from "@oh-my-pi/pi-tui/tools/daemon";
import { MAX_TIMER_DELAY_MS, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { runPsCommand } from "../../src/cli/ps-cli";
import * as brokerClients from "../../src/launch/client";
import {
	DAEMON_REPLACE_STOP_GRACE_MS,
	DAEMON_REPLY_DEADLINE_MS,
	type DaemonRpcResult,
} from "../../src/launch/protocol";
import { hasLiveOwnedService, startService, stopService } from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";
import { startBroker } from "./helpers";

const NAME = "held-service";
const TERM_IGNORING = "trap '' TERM; echo armed; sleep 600";
const READY_TIMEOUT_S = 0.05;
const BROKER_FOLLOW_BUDGET_MS = 150_000;
const LOADED_TEST_TIMEOUT_MS = 240_000;
// The grace services stop with (`stopService`).
const STOP_GRACE_MS = 5_000;
// What the client allowed on top of a start's ready timeout, or of a stop's grace, when that allowance decided
// whether the request failed. It is now how long the caller watches, and running out of it fails nothing.
const OBSERVE_SLACK_MS = 5_000;
// How long after the old allowance ran out a held service dies: a request that outlasts the old allowance by this.
const PAST_OLD_ALLOWANCE_MS = 500;
// The least time a held service's exit has to reach its record inside the caller's budget, on a loaded machine.
const SETTLE_MARGIN_MS = 1_000;
const KILL_NOW: ProcessTerminateOptions = { group: true, gracefulMs: -1, timeoutMs: 1_000 };
/**
 * Phases that say the service name is still held: the operation has not finished, so its asker may not act on
 * the generation. `queued` is one of them: an operation waiting for the name has started nothing.
 */
const HELD_PHASES = ["queued", "refreshing", "stopping", "kill pending", "exit unconfirmed", "publishing"];

interface HoldPlan {
	/** The real KILL ends the tree this long after the call, never before the call returns. */
	killAtMs?: number;
	/** How long the call runs past its grace and its hard wait, as its tree walks and steps can (`Process.terminate`). */
	overrunMs?: number;
	/** Holds until explicitly released, then kills the test-owned process tree. */
	killOnRelease?: (target: Process) => Promise<boolean>;
}

interface TerminateHold {
	/** Holds every later `Process.terminate` (see {@link spyOnTerminate}). */
	hold(plan?: HoldPlan): void;
	/** When each held call began (`performance.now()`). */
	readonly startedAt: number[];
	/** When each KILL went out, on the wall clock: the group cannot have died before the first of these. */
	readonly killSentAt: number[];
	/** When a held call's scheduled KILL ended the tree, on the wall clock, as the test saw it. It is taken after
	 * the native call returns, so it is later than the death it reports: only {@link killSentAt} bounds that from
	 * below. */
	readonly killedAt: number[];
	/** How many held calls have returned. */
	returned(): number;
	/**
	 * Ends every hold: a held call still holding delivers the real KILL now and returns its result. Then holds no more,
	 * restores `terminate`, and waits for every call it held and every KILL it delivered.
	 */
	release(): Promise<void>;
}

/**
 * Spies on `Process.prototype.terminate`; calls go through until `hold`. A held call waits its grace and its hard wait
 * (and the plan's overrun) and resolves `false`, the tree not ended.
 */
function spyOnTerminate(): TerminateHold {
	const real = Process.prototype.terminate;
	let plan: HoldPlan | undefined;
	const released = Promise.withResolvers<void>();
	const timers = new Set<NodeJS.Timeout>();
	const calls: Promise<boolean>[] = [];
	const kills: Promise<boolean>[] = [];
	const startedAt: number[] = [];
	const killedAt: number[] = [];
	let returned = 0;
	const killSentAt: number[] = [];
	const killNow = (
		target: Process,
		kill: (target: Process) => Promise<boolean> = target => real.call(target, KILL_NOW),
	): Promise<boolean> => {
		// The rejection handler is attached where the kill starts: one scheduled by the timer below is awaited only at
		// release, and a rejection before that would be an unhandled one of this test process.
		killSentAt.push(Date.now());
		const finished = kill(target)
			.then(ended => {
				// The wall clock, because a record's `startedAt` is on it too.
				killedAt.push(Date.now());
				return ended;
			})
			.catch(() => false);
		kills.push(finished);
		return finished;
	};
	const held = async (
		target: Process,
		options: ProcessTerminateOptions | undefined,
		{ killAtMs, overrunMs, killOnRelease }: HoldPlan,
	) => {
		startedAt.push(performance.now());
		if (killOnRelease) {
			await released.promise;
			const result = await killNow(target, killOnRelease);
			returned++;
			return result;
		}
		const holdMs = Math.max(0, options?.gracefulMs ?? 0) + (options?.timeoutMs ?? 0) + (overrunMs ?? 0);
		if (killAtMs !== undefined) {
			const timer = setTimeout(
				() => {
					timers.delete(timer);
					void killNow(target);
				},
				Math.max(holdMs, killAtMs),
			);
			timers.add(timer);
		}
		const ranOut = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => ranOut.resolve(true), holdMs);
		void released.promise.then(() => {
			clearTimeout(timer);
			ranOut.resolve(false);
		});
		// A held call answers for the tree as the kernel left it, like the call it stands for: it returns once the
		// process it was given has gone, and when its own hold runs out first it reports whether that process is
		// still there. Only a call that is released early kills the tree itself.
		const ended = (async () => {
			while (target.status() === "running") await Bun.sleep(50);
			return true;
		})();
		const ranOutFirst = await Promise.race([
			ranOut.promise.then(() => "ran out" as const),
			ended.then(() => "ended" as const),
		]);
		const result =
			ranOutFirst === "ended"
				? true
				: (await ranOut.promise)
					? target.status() !== "running"
					: await killNow(target);
		returned++;
		return result;
	};
	const spy = spyOn(Process.prototype, "terminate").mockImplementation(function (
		this: Process,
		options?: ProcessTerminateOptions | null,
	) {
		if (!plan) return real.call(this, options);
		const call = held(this, options ?? undefined, plan);
		calls.push(call);
		return call;
	});
	return {
		hold: next => {
			plan = next ?? {};
		},
		startedAt,
		killSentAt,
		killedAt,
		returned: () => returned,
		release: async () => {
			plan = undefined;
			released.resolve();
			for (const timer of timers) clearTimeout(timer);
			timers.clear();
			spy.mockRestore();
			await Promise.allSettled(calls);
			await Promise.allSettled(kills);
		},
	};
}

/**
 * When a held service with grace `graceMs` dies, from the held terminate's call: `PAST_OLD_ALLOWANCE_MS` after the
 * old allowance `oldAllowanceMs` ran out. Throws unless that leaves `SETTLE_MARGIN_MS` inside the caller's budget
 * `observeMs`, so a case that passes proves the new reply and not a wider timeout.
 */
function killAt(graceMs: number, oldAllowanceMs: number, observeMs: number): number {
	const at = oldAllowanceMs + PAST_OLD_ALLOWANCE_MS;
	if (at <= oldAllowanceMs || Math.max(at, graceMs) > observeMs - SETTLE_MARGIN_MS) {
		throw new Error(`A kill at ${at} ms leaves less than ${SETTLE_MARGIN_MS} ms of the caller's ${observeMs} ms`);
	}
	return at;
}

interface HeldService {
	session: ToolSession;
	client: brokerClients.DaemonBrokerClient;
	service: DaemonSnapshot;
	terminate: TerminateHold;
}

/**
 * Runs `body` against an in-process broker that runs the service `command`, ready once it prints `armed`, with
 * `Process.terminate` spied on (`spyOnTerminate`). Then releases the spy, stops the service and the broker, and gives
 * the test process back the title the broker took.
 */
async function withService(command: string, body: (held: HeldService) => Promise<void>): Promise<void> {
	using tempDir = TempDir.createSync("@omp-service-stop-reply-");
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	const client = await brokerClients.createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
	const previousTitle = process.title;
	const broker = await startBroker(client, projectDir, runtimeDir);
	const session: ToolSession = {
		cwd: projectDir,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		getSessionId: () => "stop-reply-session",
		queueLaunchCompletion: () => Promise.resolve(),
	};
	const terminate = spyOnTerminate();
	try {
		vi.spyOn(brokerClients, "daemonClientForProject").mockResolvedValue(client);
		const started = await startService(
			session,
			{ name: NAME, command, pty: false, ready: { log: "armed", timeout: 60 } },
			undefined,
			new AbortController().signal,
		);
		expect(started.readyTimedOut).toBe(false);
		await body({ session, client, service: started.daemon, terminate });
	} finally {
		await terminate.release();
		vi.restoreAllMocks();
		await client.request({ op: "stop", name: NAME, timeoutMs: 2_000 }).catch(() => undefined);
		await client.request({ op: "shutdown" }).catch(() => undefined);
		client.close();
		await broker.finished;
		process.title = previousTitle;
	}
}

/** Polls `condition` every 50 ms up to `timeoutMs`; `true` once it holds. No event reports what these rows wait on. */
async function until(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (await condition()) return true;
		if (performance.now() >= deadline) return false;
		await Bun.sleep(50);
	}
}

/** The phase a request carries back when the broker's operation outlived the caller's watch, or `undefined`. */
function pendingPhase(error: unknown): string | undefined {
	return error instanceof brokerClients.DaemonOperationPendingError ? error.phase : undefined;
}

/**
 * Follows the original request by id when its reply is pending or silent.
 */
async function toTheEnd<T>(
	client: brokerClients.DaemonBrokerClient,
	request: Promise<T>,
	deadline: number,
): Promise<T | DaemonRpcResult> {
	try {
		return await request;
	} catch (error) {
		const operationId = unfinishedOperation(error);
		if (operationId === undefined) throw error;
		let lastError: unknown = error;
		while (performance.now() < deadline) {
			try {
				return await client.request({ op: "status", operationId });
			} catch (again) {
				if (unfinishedOperation(again) === undefined) throw again;
				lastError = again;
			}
			await Bun.sleep(100);
		}
		throw new Error(`Timed out following daemon operation ${operationId}`, { cause: lastError });
	}
}

/**
 * The operation a request left unfinished: the one a `pending` names, or, when no answer came at all, the request's
 * own id, which is the id of the operation the broker admitted for it.
 */
function unfinishedOperation(error: unknown): string | undefined {
	if (error instanceof brokerClients.DaemonOperationPendingError) return error.operationId;
	if (error instanceof brokerClients.DaemonBrokerUnresponsiveError) return error.requestId;
	return undefined;
}

it(
	"launches a replacement only once the group it replaces has gone",
	async () => {
		const deadline = performance.now() + BROKER_FOLLOW_BUDGET_MS;
		await withService(TERM_IGNORING, async ({ session, client, service, terminate }) => {
			const readyMs = READY_TIMEOUT_S * 1_000;
			const oldAllowanceMs = readyMs + OBSERVE_SLACK_MS;
			const observeMs = DAEMON_REPLACE_STOP_GRACE_MS + readyMs + OBSERVE_SLACK_MS;
			const killsAt = killAt(DAEMON_REPLACE_STOP_GRACE_MS, oldAllowanceMs, observeMs);
			terminate.hold({ killAtMs: killsAt });
			const requested = performance.now();
			const oldRootMark = Process.fromPid(service.pid ?? -1)?.startMark;
			// Ask the broker to wait for readiness as part of the start, so status returns the same result.
			const answer = await toTheEnd(
				client,
				startService(session, {
					name: NAME,
					command: "sleep 600",
					pty: false,
					ready: { log: "never printed", timeout: READY_TIMEOUT_S },
				}),
				deadline,
			);
			const took = performance.now() - requested;
			// The start's own result when it came in the caller's time, else the result its operation ended with.
			const replacement =
				"op" in answer
					? answer.op === "start"
						? { daemon: answer.daemon, readyTimedOut: answer.readyTimedOut, readyInterrupted: false }
						: undefined
					: answer;
			if (!replacement) throw new Error("The replacing start ended with no start result");
			const launchedAt = replacement.daemon.startedAt;
			const readyWindow = Date.now() - launchedAt;
			expect({
				replaced: replacement.daemon.id !== service.id,
				readyTimedOut: replacement.readyTimedOut,
				interrupted: replacement.readyInterrupted,
				// At least one: a call that answers "the tree is not gone" while the process is still there is asked
				// again from a fresh pin, so the count is what the kernel made of the hold, not a fixed number.
				held: terminate.startedAt.length >= 1,
				// The ordering is read from what the test saw, not from what it scheduled: the group cannot have died
				// before the first KILL went out, and the old root is gone by the time the replacement is in hand. A
				// scheduled kill time the kernel never reached would prove neither.
				launchedAfterTheKillWentOut: launchedAt >= Math.min(...terminate.killSentAt),
				oldRootGone: oldRootMark !== undefined && Process.fromPid(service.pid ?? -1)?.startMark !== oldRootMark,
				killsDelivered: terminate.killedAt.length >= 1,
				readyWindowFromLaunch: readyWindow >= readyMs,
			}).toEqual({
				replaced: true,
				readyTimedOut: true,
				interrupted: false,
				held: true,
				launchedAfterTheKillWentOut: true,
				oldRootGone: true,
				killsDelivered: true,
				readyWindowFromLaunch: true,
			});
			// Without this the stop could fit in the old allowance, and the test could not tell the two apart.
			expect(took).toBeGreaterThan(oldAllowanceMs);
		});
	},
	LOADED_TEST_TIMEOUT_MS,
);

it(
	"answers a stop with the phase it reached, keeps the name, and ends the service when the kill lands",
	async () => {
		await withService(TERM_IGNORING, async ({ client, service, terminate }) => {
			// Held with no kill at all: the stop cannot finish inside any budget, which is the case the old client turned
			// into "Daemon stop request timed out" while the broker went on stopping. Both requests are watched at once,
			// so both are answered while that kill is still held.
			terminate.hold({
				killOnRelease: async target => {
					const tree = [target, ...target.children()];
					target.killTree();
					return until(() => tree.every(process => process.status() !== "running"), BROKER_FOLLOW_BUDGET_MS);
				},
			});
			const original = Process.fromPid(service.pid ?? -1);
			const requested = performance.now();
			const stopRequest = client
				.request({ op: "stop", name: NAME, timeoutMs: STOP_GRACE_MS, id: service.id })
				.then(result => result.op, pendingPhase);
			// A replacement cannot start while the stop holds the name, and it must not launch over the live process.
			const startRequest = client.request({
				op: "start",
				spec: {
					name: NAME,
					application: "/bin/sh",
					args: ["-c", "echo armed; exec sleep 600"],
					env: {},
					cwd: process.cwd(),
					pty: false,
					ready: { log: "armed", timeoutMs: 50 },
					restart: "no",
					persist: false,
					detached: false,
				},
				replace: true,
				awaitReady: false,
			});
			const [stopped, replacing] = await Promise.all([
				stopRequest,
				startRequest.then(result => result.op, pendingPhase),
			]);
			const stopTook = performance.now() - requested;
			// Read when both have answered, before the read below, which can itself arrive late.
			const held = terminate.startedAt.length;
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
			expect({
				stopped: HELD_PHASES.includes(String(stopped)),
				replacing: HELD_PHASES.includes(String(replacing)),
				state: described.daemon.state,
				stillTheOldGeneration: described.daemon.id === service.id,
				held,
			}).toEqual({
				stopped: true,
				replacing: true,
				state: "stopping",
				stillTheOldGeneration: true,
				held: 1,
			});
			expect(stopTook).toBeGreaterThan(STOP_GRACE_MS + OBSERVE_SLACK_MS - SETTLE_MARGIN_MS);
			// Released, the kill ends the service, the record settles, and the replacement that queued behind the stop
			// launches: one replacement, and only after the process it replaces has gone.
			await terminate.release();
			const deadline = performance.now() + BROKER_FOLLOW_BUDGET_MS;
			await toTheEnd(client, startRequest, deadline);
			const replaced = await until(async () => {
				const seen = await toTheEnd(client, client.request({ op: "describe", name: NAME }), deadline);
				return seen.op === "describe" && seen.daemon.pid !== undefined && seen.daemon.pid !== service.pid;
			}, deadline - performance.now());
			expect({ replaced, originalStillRunning: original?.status() === "running" }).toEqual({
				replaced: true,
				originalStillRunning: false,
			});
		});
	},
	LOADED_TEST_TIMEOUT_MS,
);

it(
	"answers a stop with the ended service once its kill lands, past the broker's own old bound",
	async () => {
		const deadline = performance.now() + BROKER_FOLLOW_BUDGET_MS;
		await withService(TERM_IGNORING, async ({ client, service, terminate }) => {
			const graceMs = 2_000;
			// A held terminate lasts past the broker's old grace-plus-one-second bound.
			const oldBrokerBoundMs = graceMs + 1_000;
			terminate.hold({ killAtMs: oldBrokerBoundMs + 1_000 });
			const requested = performance.now();
			const stopped = await toTheEnd(
				client,
				client.request({ op: "stop", name: NAME, timeoutMs: graceMs, id: service.id }),
				deadline,
			);
			const took = performance.now() - requested;
			if (stopped.op !== "stop") throw new Error(`Unexpected daemon ${stopped.op} response`);
			expect({
				ended: TERMINAL_STATES[stopped.daemon.state],
				// At least one: a call that answers "not gone" while the kill is still landing is asked again from a fresh
				// pin, so the count is what the kernel made of the hold, not a fixed number.
				held: terminate.startedAt.length >= 1,
			}).toEqual({ ended: true, held: true });
			// The old broker gave the name up at its bound with the process still there; this stop ends after it.
			expect(took).toBeGreaterThan(oldBrokerBoundMs);
		});
	},
	LOADED_TEST_TIMEOUT_MS,
);

/** The held kill went on without the request: released, it ends the service, and the record settles. */
async function expectTheKillToEnd(client: brokerClients.DaemonBrokerClient, terminate: TerminateHold): Promise<void> {
	await terminate.release();
	const waited = await client.request({ op: "wait", name: NAME, for: "exit", timeoutMs: 10_000 });
	if (waited.op !== "wait") throw new Error(`Unexpected daemon ${waited.op} response`);
	const described = await client.request({ op: "describe", name: NAME });
	if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
	expect({ timedOut: waited.timedOut, ended: TERMINAL_STATES[described.daemon.state] }).toEqual({
		timedOut: false,
		ended: true,
	});
}

// How long the service cannot be pinned (as with no descriptor left) from the stop request on: the stop's own pin
// fails, so its kill waits for a later pin, which the broker's wait for the record then makes.
const PIN_REFUSED_MS = 2_000;

it("keeps a stop pending while a kill made from a later pin still runs", async () => {
	await withService(TERM_IGNORING, async ({ client, service, terminate }) => {
		const realFromPid = Process.fromPid.bind(Process);
		let requested = Number.POSITIVE_INFINITY;
		const pin = spyOn(Process, "fromPid").mockImplementation(pid =>
			pid === service.pid && performance.now() - requested < PIN_REFUSED_MS ? null : realFromPid(pid),
		);
		try {
			terminate.hold();
			requested = performance.now();
			const stopped = await client
				.request({ op: "stop", name: NAME, timeoutMs: STOP_GRACE_MS, id: service.id })
				.then(result => result.op, pendingPhase);
			// Read when the stop answers, before the read below, which can itself arrive late.
			const fromLaterPin = terminate.startedAt.map(at => at - requested >= PIN_REFUSED_MS);
			const returned = terminate.returned();
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
			// One kill, made from a pin after the stop's own failed, and still holding when the stop answered.
			expect({
				phase: HELD_PHASES.includes(String(stopped)),
				state: described.daemon.state,
				fromLaterPin,
				returned,
			}).toEqual({ phase: true, state: "stopping", fromLaterPin: [true], returned: 0 });
		} finally {
			pin.mockRestore();
		}
		await expectTheKillToEnd(client, terminate);
	});
}, 90_000);

it("keeps a stop pending while the native terminate runs past its own bounds", async () => {
	await withService(TERM_IGNORING, async ({ client, service, terminate }) => {
		// Past the stop's own waits by more than any slack a client could add: a request that waited for the call
		// would be the one thing the broker must never ask of it.
		terminate.hold({ overrunMs: 8_000 });
		const stopped = await client
			.request({ op: "stop", name: NAME, timeoutMs: 2_000, id: service.id })
			.then(result => result.op, pendingPhase);
		// Read when the stop answers, not after the read below: an answer can reach this process seconds late, and the
		// held call is allowed to return and be made again after the stop has answered.
		const held = terminate.startedAt.length;
		const returned = terminate.returned();
		const described = await client.request({ op: "describe", name: NAME });
		if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
		expect({
			phase: HELD_PHASES.includes(String(stopped)),
			state: described.daemon.state,
			held,
			returned,
		}).toEqual({ phase: true, state: "stopping", held: 1, returned: 0 });
		await expectTheKillToEnd(client, terminate);
	});
}, 90_000);

it("takes a stop with a negative grace, and one longer than a timer holds", async () => {
	// `omp ps stop --timeout=-3` (the TERM, then the KILL with no wait between them) and `--timeout=3000000`, on a
	// service that ignores TERM. Both run through the CLI, because its seconds-to-milliseconds conversion is where
	// a grace of this size reaches the broker from. The negative one reaches no timer: it is already past. The
	// oversized one is 3,000,000,000 ms, past both the 2,147,483,647 ms a timer holds and the 32-bit grace the
	// native terminate takes, where it used to arrive as another number and kill at once. It is refused instead,
	// naming the limit, and the service it was asked about is left running rather than killed by a wrong reading.
	const outcomes: unknown[] = [];
	for (const timeoutSeconds of [-3, 3_000_000]) {
		await withService(TERM_IGNORING, async ({ client, session, service }) => {
			const root = Process.fromPid(service.pid ?? -1);
			const refusals: string[] = [];
			const asked: number[] = [];
			const request = client.request.bind(client);
			const spy = spyOn(client, "request").mockImplementation(async (operation, signal) => {
				if (operation.op === "stop") asked.push(operation.timeoutMs ?? Number.NaN);
				return await request(operation, signal);
			});
			const printed = spyOn(console, "log").mockImplementation(() => undefined);
			const failed = spyOn(console, "error").mockImplementation(line => {
				refusals.push(String(line));
			});
			const previousExitCode = process.exitCode;
			const requested = performance.now();
			try {
				await runPsCommand({
					action: "stop",
					name: NAME,
					flags: {
						all: false,
						json: true,
						plain: true,
						follow: false,
						head: false,
						dir: session.cwd,
						timeout: timeoutSeconds,
					},
				});
			} finally {
				// Bun keeps a nonzero exit status when exitCode is reset to undefined.
				process.exitCode = previousExitCode ?? 0;
				spy.mockRestore();
				printed.mockRestore();
				failed.mockRestore();
			}
			const described = await client.request({ op: "describe", name: NAME });
			outcomes.push({
				timeoutSeconds,
				graceMs: asked,
				reachesNoTimer: asked.every(ms => ms <= 0 || ms > MAX_TIMER_DELAY_MS),
				refused: refusals.some(line => line.includes("2147483647 ms a stop can wait")),
				ended: described.op === "describe" && TERMINAL_STATES[described.daemon.state] === true,
				stillRunning: root?.status() === "running",
				promptly: performance.now() - requested < 20_000,
			});
		});
	}
	expect(outcomes).toEqual([
		{
			timeoutSeconds: -3,
			graceMs: [-3_000],
			reachesNoTimer: true,
			refused: false,
			ended: true,
			stillRunning: false,
			promptly: true,
		},
		{
			timeoutSeconds: 3_000_000,
			graceMs: [3_000_000_000],
			reachesNoTimer: true,
			refused: true,
			ended: false,
			stillRunning: true,
			promptly: true,
		},
	]);
}, 90_000);

it("answers every request inside the reply deadline while a service is being retired", async () => {
	await withService(TERM_IGNORING, async ({ client, service, terminate }) => {
		terminate.hold();
		const stop = client
			.request({ op: "stop", name: NAME, timeoutMs: STOP_GRACE_MS, id: service.id })
			.then(result => result.op, pendingPhase);
		await Bun.sleep(200);
		const timings: number[] = [];
		for (const operation of [{ op: "ping" } as const, { op: "list" } as const]) {
			const at = performance.now();
			await client.request(operation);
			timings.push(performance.now() - at);
		}
		expect(timings.every(each => each < DAEMON_REPLY_DEADLINE_MS)).toBe(true);
		await stop;
		await expectTheKillToEnd(client, terminate);
	});
}, 90_000);

it("counts a service whose stop is still running as live, and stops counting it when the retirement ends", async () => {
	await withService(TERM_IGNORING, async ({ session, terminate }) => {
		// What the session's own tools read (`wait`): a stop the broker is still running has not freed the name, so
		// the service is still this session's to wait on. The retirement, not the answer to the request, ends that.
		terminate.hold();
		const said = await stopService(session, NAME).then(
			() => "stopped",
			error => (error instanceof Error ? error.message : String(error)),
		);
		expect({
			phaseNamed: HELD_PHASES.some(phase => said.includes(`is still ${phase}`)),
			operationNamed: /operation [\w-]+/.test(said),
			liveWhileStopping: hasLiveOwnedService(session),
		}).toEqual({ phaseNamed: true, operationNamed: true, liveWhileStopping: true });
		// The held kill lands, the broker finishes retiring the generation, and the session hears it.
		await terminate.release();
		expect(await until(() => !hasLiveOwnedService(session), 30_000)).toBe(true);
	});
}, 90_000);
