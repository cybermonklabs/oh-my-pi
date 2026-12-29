// Integration tests of a service's ready wait when the client waits for readiness itself (`startService` with a
// ready interrupt): it asks the broker to launch the service without waiting, then waits for what is left of the
// spec's timeout. What is left is counted from the launch, on monotonic clocks: the broker's answer says how long ago
// it launched the process (`launchedMsAgo`). A broker that does not say (a released one) gets the time since its
// wall-clock `startedAt`, at least 0 and at most the time since the client's request, so a backward step of the wall
// clock does not hold the wait and a forward one does not cut it to nothing. A count from the request alone would
// also spend the time the broker took before the launch.
import { expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import * as brokerClients from "../../src/launch/client";
import {
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_RUNTIME_DIR_ENV,
	type DaemonOperation,
} from "../../src/launch/protocol";
import { startService } from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";

const NAME = "never-ready";

interface EmbeddedBroker {
	/** Settles once this in-process broker has shut down. */
	finished: Promise<void>;
}

/**
 * Starts the in-process broker and waits until it accepts connections. The result wraps `finished`: an async function
 * that returned the promise itself would make its caller's `await` wait for the broker's shutdown.
 */
async function startBroker(projectDir: string, runtimeDir: string): Promise<EmbeddedBroker> {
	const saved = [DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV, DAEMON_IDLE_GRACE_ENV].map(
		name => [name, process.env[name]] as const,
	);
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = "5000";
	const listening = Promise.withResolvers<boolean>();
	const finished = startDaemonBrokerFromEnvironment({ onListening: () => listening.resolve(true) });
	for (const [name, value] of saved) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	if (!(await Promise.race([listening.promise, finished.then(() => false)])))
		throw new Error("In-process daemon broker did not claim its scope");
	return { finished };
}

/** Runs `body` against an in-process broker that the client talks to, then stops the service and the broker. */
async function withBroker(
	prefix: string,
	body: (session: ToolSession, client: brokerClients.DaemonBrokerClient) => Promise<void>,
): Promise<void> {
	using tempDir = TempDir.createSync(prefix);
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	const client = await brokerClients.createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
	const previousTitle = process.title;
	const broker = await startBroker(projectDir, runtimeDir);
	let brokerFinished = false;
	void broker.finished.then(() => {
		brokerFinished = true;
	});
	const session: ToolSession = {
		cwd: projectDir,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getAgentId: () => "Main",
		getSessionId: () => "clock-session",
		queueLaunchCompletion: () => Promise.resolve(),
	};
	try {
		vi.spyOn(brokerClients, "daemonClientForProject").mockResolvedValue(client);
		// The in-process broker still runs (a `finished` that had settled would have set the flag by this tick), so
		// the client talks to it and not to a broker of its own spawning.
		await Promise.resolve();
		expect(brokerFinished).toBe(false);
		await body(session, client);
	} finally {
		vi.restoreAllMocks();
		await client.request({ op: "stop", name: NAME, timeoutMs: 2_000 }).catch(() => undefined);
		await client.request({ op: "shutdown" }).catch(() => undefined);
		client.close();
		await broker.finished;
		process.title = previousTitle;
	}
}

/**
 * Starts a service that never becomes ready, with a 1 s ready wait, and steps the wall clock by `stepMs` once the
 * broker has launched it. With `released`, the start answer loses `launchedMsAgo`, as a released broker's does.
 * Returns how long the start took from its request, or fails if the wait is still open after 15 s.
 */
async function waitAcrossAStep(
	session: ToolSession,
	client: brokerClients.DaemonBrokerClient,
	stepMs: number,
	released: boolean,
): Promise<number> {
	const realNow = Date.now.bind(Date);
	const realRequest = client.request.bind(client);
	vi.spyOn(client, "request").mockImplementation(async (operation: DaemonOperation, signal?: AbortSignal) => {
		const result = await realRequest(operation, signal);
		if (result.op === "start") {
			if (released) delete result.launchedMsAgo;
			spyOn(Date, "now").mockImplementation(() => realNow() + stepMs);
		}
		return result;
	});
	const neverInterrupted = new AbortController();
	const requested = performance.now();
	const started = startService(
		session,
		{ name: NAME, command: "sleep 600", ready: { log: "never printed", timeout: 1 } },
		undefined,
		neverInterrupted.signal,
	);
	// The bound is timed on the monotonic clock, which the step does not move.
	const held = Bun.sleep(15_000).then(() => "held" as const);
	const outcome = await Promise.race([started, held]);
	const took = performance.now() - requested;
	if (outcome === "held") throw new Error("the ready wait did not end");
	expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
		readyTimedOut: true,
		interrupted: false,
	});
	return took;
}

// The whole 1 s wait, less the timers' own slack.
const WHOLE_WAIT_MS = 1_000 - 50;

it("times a service's ready wait on the monotonic clock: a backward step of the wall clock does not hold it", async () => {
	await withBroker("@omp-service-ready-clock-", async (session, client) => {
		// A wait measured from the broker's wall-clock start would last 60 s more.
		expect(await waitAcrossAStep(session, client, -60_000, false)).toBeGreaterThanOrEqual(WHOLE_WAIT_MS);
	});
}, 30_000);

it("does not hold a service's ready wait across a backward step with a broker that does not say when it launched", async () => {
	await withBroker("@omp-service-ready-released-back-", async (session, client) => {
		// The time since `startedAt` reads -60 s: without its floor of 0 the wait would last 61 s.
		expect(await waitAcrossAStep(session, client, -60_000, true)).toBeGreaterThanOrEqual(WHOLE_WAIT_MS);
	});
}, 30_000);

it("does not cut a service's ready wait across a forward step with a broker that does not say when it launched", async () => {
	await withBroker("@omp-service-ready-released-fwd-", async (session, client) => {
		// The time since `startedAt` reads 60 s: without its bound by the time since the request, nothing would be
		// left of the 1 s wait.
		expect(await waitAcrossAStep(session, client, 60_000, true)).toBeGreaterThanOrEqual(WHOLE_WAIT_MS);
	});
}, 30_000);

/** How long the second start of `replaceTakes` took from its request, and the ready wait it then asked the broker for. */
interface ReplaceTimes {
	took: number;
	/** The `timeoutMs` of the replacement's ready wait, as the client sent it to the broker. */
	waitBudget: number;
}

/**
 * Replaces a service that ignores TERM, ready once its trap is set, with one that never becomes ready: the replace takes
 * the broker's 2 s stop grace before the KILL, all before the new service's launch. Returns how long the second start
 * took from its request, and the `timeoutMs` of the ready wait the client sent the broker after the start's answer:
 * what was left of the 3 s, read as it went out, so a late answer to the wait cannot hide it. With `released`, the
 * start answers then lose `launchedMsAgo`, as a released broker's do.
 */
async function replaceTakes(
	session: ToolSession,
	client: brokerClients.DaemonBrokerClient,
	released: boolean,
): Promise<ReplaceTimes> {
	let replacing = false;
	let saidWhenLaunched: boolean | undefined;
	let waitBudget: number | undefined;
	const realRequest = client.request.bind(client);
	vi.spyOn(client, "request").mockImplementation(async (operation: DaemonOperation, signal?: AbortSignal) => {
		if (replacing && operation.op === "wait" && operation.for === "ready") waitBudget = operation.timeoutMs;
		const result = await realRequest(operation, signal);
		if (result.op === "start") {
			if (replacing) saidWhenLaunched = result.launchedMsAgo !== undefined;
			if (released) delete result.launchedMsAgo;
		}
		return result;
	});
	const neverInterrupted = new AbortController();
	const ignoring = await startService(
		session,
		{
			name: NAME,
			command: "trap '' TERM; echo armed; sleep 600",
			pty: false,
			ready: { log: "armed", timeout: 60 },
		},
		undefined,
		neverInterrupted.signal,
	);
	expect(ignoring.readyTimedOut).toBe(false);
	replacing = true;
	const requested = performance.now();
	const outcome = await startService(
		session,
		{ name: NAME, command: "sleep 600", pty: false, ready: { log: "never printed", timeout: 3 } },
		undefined,
		neverInterrupted.signal,
	);
	const ended = performance.now();
	expect({ readyTimedOut: outcome.readyTimedOut, interrupted: outcome.readyInterrupted }).toEqual({
		readyTimedOut: true,
		interrupted: false,
	});
	// Without it the first case would count the wait by `startedAt`, as the released case does.
	if (!saidWhenLaunched) throw new Error("the broker did not say when it launched the replacement");
	if (waitBudget === undefined) throw new Error("the client sent no ready wait after the replacement's start");
	return { took: ended - requested, waitBudget };
}

// At least the 2 s stop and then the whole 3 s wait; a wait counted from the request ends about 1 s after the launch,
// 3 s after the request. 50 ms is the timers' own slack.
const STOP_THEN_WAIT_MS = 2_000 + 3_000 - 50;
// Counted from the launch, nearly the whole 3 s is left when the client sends the wait: less only the start answer's
// way back. Counted from the request, the 2 s stop has used at least 2 s of it, so at most 1 s is left, and none when a
// loaded machine makes the stop take the whole 3 s: such a replace passes the bound above with no wait at all. 2 s lies
// between the two. The budget is read as it goes out, so neither a slow replace nor a late answer can move it.
const WAIT_BUDGET_MS = 2_000;

it("counts a service's ready wait from its launch: the stop of the service it replaces does not use it up", async () => {
	await withBroker("@omp-service-ready-launch-", async (session, client) => {
		const { took, waitBudget } = await replaceTakes(session, client, false);
		expect(took).toBeGreaterThanOrEqual(STOP_THEN_WAIT_MS);
		expect(waitBudget).toBeGreaterThanOrEqual(WAIT_BUDGET_MS);
	});
}, 30_000);

it("counts a service's ready wait from its launch with a broker that does not say when it launched", async () => {
	await withBroker("@omp-service-ready-released-", async (session, client) => {
		const { took, waitBudget } = await replaceTakes(session, client, true);
		expect(took).toBeGreaterThanOrEqual(STOP_THEN_WAIT_MS);
		expect(waitBudget).toBeGreaterThanOrEqual(WAIT_BUDGET_MS);
	});
}, 30_000);

// How many times the row below lets the broker read its clock with the wait open, at each held reading. The broker
// reads it once for each 50 ms poll of an open wait (and its polling refresh may read it once more); a broker that
// answers at once reads it at most a few times before it answers.
const LOOKS = 20;
// How far short of, and then past, the deadline the row below sets the broker's clock.
const DEADLINE_MARGIN_MS = 100;

// The budget above is what the client asks for, not what the broker does with it: a broker that answered the wait at
// once would still pass those rows. Here the broker's own monotonic clock (`performance.now`, which this in-process
// broker shares with the test) reads only what the row sets from the moment the wait goes out. Held still, and then
// set just short of the deadline, the wait must stay open while the broker reads its clock LOOKS times; set past it,
// the broker must answer that the wait timed out, with the service still live. The row awaits the broker's own reads
// and its answer, never a length of real time, so neither a loaded machine nor a late answer can pass or fail it.
it("holds a service's ready wait open at the broker until its deadline on the broker's clock", async () => {
	await withBroker("@omp-service-ready-held-", async (session, client) => {
		const realNow = performance.now.bind(performance);
		let clock = realNow();
		let reads = 0;
		let readsWanted = Number.POSITIVE_INFINITY;
		let enoughReads = Promise.withResolvers<void>();
		const waitSent = Promise.withResolvers<number>();
		const realRequest = client.request.bind(client);
		vi.spyOn(client, "request").mockImplementation(async (operation: DaemonOperation, signal?: AbortSignal) => {
			if (operation.op === "wait" && operation.for === "ready") {
				clock = realNow();
				spyOn(performance, "now").mockImplementation(() => {
					if (++reads >= readsWanted) enoughReads.resolve();
					return clock;
				});
				waitSent.resolve(operation.timeoutMs);
			}
			return realRequest(operation, signal);
		});
		const neverInterrupted = new AbortController();
		const started = startService(
			session,
			{ name: NAME, command: "sleep 600", pty: false, ready: { log: "never printed", timeout: 10 } },
			undefined,
			neverInterrupted.signal,
		);
		const budget = await waitSent.promise;
		const heldAt = clock;
		let answeredAfterReads: number | undefined;
		const outcome = started.then(result => {
			answeredAfterReads = reads;
			return result;
		});
		/** Sets the broker's clock, then settles once the broker has read it LOOKS more times, or has answered. */
		const holdAt = async (reading: number): Promise<void> => {
			clock = reading;
			enoughReads = Promise.withResolvers<void>();
			readsWanted = reads + LOOKS;
			await Promise.race([enoughReads.promise, outcome]);
		};
		await holdAt(heldAt);
		expect({ answeredWithTheClockHeldAfterReads: answeredAfterReads }).toEqual({
			answeredWithTheClockHeldAfterReads: undefined,
		});
		await holdAt(heldAt + budget - DEADLINE_MARGIN_MS);
		expect({ answeredShortOfTheDeadlineAfterReads: answeredAfterReads }).toEqual({
			answeredShortOfTheDeadlineAfterReads: undefined,
		});
		clock = heldAt + budget + DEADLINE_MARGIN_MS;
		const result = await outcome;
		// The budget is nearly the whole 10 s, so the steps above held the wait well inside it. The generation is still
		// live and still waits for its readiness, so the timeout is the broker's deadline, not an exit.
		expect({ budgetOver: budget > 9_000, readyTimedOut: result.readyTimedOut, state: result.daemon.state }).toEqual({
			budgetOver: true,
			readyTimedOut: true,
			state: "starting",
		});
	});
}, 30_000);
