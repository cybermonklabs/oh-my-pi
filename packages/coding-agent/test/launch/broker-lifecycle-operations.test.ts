// The broker owns one lifecycle operation per service name. A request gets that operation's result or a `pending`
// answer carrying its id and phase; the name stays reserved until the generation being retired is confirmed gone and
// its log and metadata are written; and automatic restart and recovery pass the same gate. These tests hold the
// native terminate, the metadata write, and the broker's replies, which is where the old contract broke: a restart
// acknowledged a new generation at 8,004 ms with the old process still running, and requests that queued behind a
// held kill failed with "request timed out" while the broker went on working.
//
// The holds are the behaviour under test, not a guess at how long something takes: the client's deadline is a timer
// of this same loop (`client.ts`), so a fake clock would move the deadline with the hold and neither side would be
// tested.
import { expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, Process, type ProcessTerminateOptions } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	createDaemonBrokerClient,
	type DaemonBrokerClient,
	DaemonBrokerUnresponsiveError,
	DaemonOperationPendingError,
	observationBudgetMs,
} from "../../src/launch/client";
import { DAEMON_META_FILE, DAEMON_SPEC_FILE } from "../../src/launch/paths";
import { DAEMON_REPLY_DEADLINE_MS } from "../../src/launch/protocol";
import * as atomicFile from "../../src/utils/atomic-file";
import { startBroker } from "./helpers";
import type { DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";

const NAME = "sample";
const BROKER_READ_BUDGET_MS = 150_000;
const LOADED_TEST_TIMEOUT_MS = 240_000;
const KILL_NOW: ProcessTerminateOptions = { group: true, gracefulMs: -1, timeoutMs: 1_000 };
const nativeTerminate = Process.prototype.terminate;
const nativePin = Process.fromPid.bind(Process);

interface Fixture {
	client: DaemonBrokerClient;
	spec: DaemonSpec;
	/** Starts the service and returns its snapshot, with the process pinned for the test's own checks. */
	start(): Promise<{ id: string; pid: number }>;
	/** Pins `pid` and keeps the handle, so a later status read is that process's and never a pid reuse. */
	pin(pid: number | undefined): Process | undefined;
	projectDir: string;
	runtimeDir: string;
}

/** Polls `condition` every 50 ms up to `timeoutMs`; `true` once it holds. No event reports what these tests wait on. */
async function until(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (await condition()) return true;
		if (performance.now() >= deadline) return false;
		await Bun.sleep(50);
	}
}

async function fixture(body: (context: Fixture) => Promise<void>): Promise<void> {
	using tempDir = TempDir.createSync("@omp-broker-lifecycle-");
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
	const previousTitle = process.title;
	const broker = await startBroker(client, projectDir, runtimeDir);
	const handles: Process[] = [];
	const spec: DaemonSpec = {
		name: NAME,
		application: "/bin/sh",
		args: ["-c", "echo armed; exec sleep 600"],
		env: {},
		cwd: projectDir,
		pty: false,
		ready: { log: "armed", timeoutMs: 1_500 },
		restart: "no",
		persist: false,
		detached: false,
	};
	const pin = (pid: number | undefined): Process | undefined => {
		const target = pid === undefined ? null : nativePin(pid);
		if (target) handles.push(target);
		return target ?? undefined;
	};
	try {
		await body({
			client,
			spec,
			projectDir,
			runtimeDir,
			pin,
			start: async () => {
				const answer = await client.request({ op: "start", spec });
				if (answer.op !== "start" || answer.readyTimedOut || !answer.daemon.pid) {
					throw new Error(`The fixture did not start a ready service: ${answer.op}`);
				}
				pin(answer.daemon.pid);
				return { id: answer.daemon.id, pid: answer.daemon.pid };
			},
		});
	} finally {
		vi.restoreAllMocks();
		for (const owned of handles) if (owned.status() === "running") await nativeTerminate.call(owned, KILL_NOW);
		await client.request({ op: "shutdown" }).catch(() => undefined);
		client.close();
		await broker.finished;
		process.title = previousTitle;
	}
}

/**
 * Holds every `Process.terminate` of `pid` until the returned release, which then kills the tree for real. Other
 * processes terminate as they would. This stands for a kernel that holds a process past its KILL.
 */
function holdTerminate(
	pid: number,
	kill: (target: Process) => Promise<boolean> = target => nativeTerminate.call(target, KILL_NOW),
): { release: () => Promise<void>; began: Promise<void> } {
	const began = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const finished: Promise<unknown>[] = [];
	const spy = spyOn(Process.prototype, "terminate").mockImplementation(function (
		this: Process,
		options?: ProcessTerminateOptions | null,
	) {
		if (this.pid !== pid) return nativeTerminate.call(this, options);
		began.resolve();
		const held = released.promise.then(() => kill(this));
		finished.push(held.catch(() => false));
		return held;
	});
	return {
		began: began.promise,
		release: async () => {
			spy.mockRestore();
			released.resolve();
			await Promise.allSettled(finished);
		},
	};
}

/** The phase a request carried back when the broker's operation outlived the caller's watch, or `undefined`. */
function pendingPhase(error: unknown): string | undefined {
	return error instanceof DaemonOperationPendingError ? error.phase : undefined;
}

/** Retries reads when the broker has yet to answer or the operation is still pending. */
async function readBroker<T>(read: () => Promise<T>, deadline: number, description: string): Promise<T> {
	let lastError: unknown;
	while (performance.now() < deadline) {
		try {
			return await read();
		} catch (error) {
			if (!(error instanceof DaemonOperationPendingError || error instanceof DaemonBrokerUnresponsiveError)) {
				throw error;
			}
			lastError = error;
		}
		await Bun.sleep(100);
	}
	throw new Error(`Timed out reading ${description}`, { cause: lastError });
}

/** Reads the original operation until it reaches the requested phase or returns a final result. */
async function settledPhase(
	client: DaemonBrokerClient,
	error: unknown,
	deadline: number,
	reached?: (phase: string) => boolean,
): Promise<string> {
	const operationId =
		error instanceof DaemonOperationPendingError
			? error.operationId
			: error instanceof DaemonBrokerUnresponsiveError
				? error.requestId
				: undefined;
	if (operationId === undefined) throw error;
	if (error instanceof DaemonOperationPendingError && reached?.(error.phase)) return error.phase;
	return readBroker(
		async () => {
			try {
				return (await client.request({ op: "status", operationId })).op;
			} catch (again) {
				if (again instanceof DaemonOperationPendingError && reached?.(again.phase)) return again.phase;
				throw again;
			}
		},
		deadline,
		`daemon operation ${operationId}`,
	);
}

/**
 * Phases that say the service name is still held: the operation has not finished, so its asker may not act on the
 * generation. `queued` is one of them: an operation that waits for the name has started nothing.
 */
const HELD_PHASES = ["queued", "refreshing", "stopping", "kill pending", "exit unconfirmed", "publishing"];

/** "held" when a request came back with a phase that keeps the name, else the phase or failure it came back with. */
function held(error: unknown): string {
	const phase = pendingPhase(error);
	if (phase !== undefined) return HELD_PHASES.includes(phase) ? "held" : phase;
	return error instanceof Error ? error.message : String(error);
}

it("never acknowledges a restart's new generation while the old process still runs", async () => {
	await fixture(async ({ client, start, pin }) => {
		const initial = await start();
		const control = pin(initial.pid);
		const baseline = await client.request({ op: "restart", name: NAME });
		if (baseline.op !== "restart") throw new Error(`Unexpected daemon ${baseline.op} response`);
		const old = pin(baseline.daemon.pid);
		// The control: with nothing held, a restart retires the old process before it answers.
		expect({ first: String(control?.status()), second: String(old?.status()) }).toEqual({
			first: "exited",
			second: "running",
		});
		const hold = holdTerminate(baseline.daemon.pid ?? -1);
		try {
			const phase = await client.request({ op: "restart", name: NAME }).then(result => result.op, held);
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
			expect({
				// A phase, not a failure, and not a result: the broker answered `pending` well inside its reply
				// deadline, or the client would have called it unresponsive instead.
				phase,
				sameProcess: described.daemon.pid === baseline.daemon.pid,
				oldStillRunning: old?.status() === "running",
			}).toEqual({ phase: "held", sameProcess: true, oldStillRunning: true });
		} finally {
			await hold.release();
		}
		// Released, the restart finishes: one new generation, and the old process gone.
		const replaced = await until(async () => {
			const described = await client.request({ op: "describe", name: NAME });
			return (
				described.op === "describe" &&
				described.daemon.pid !== baseline.daemon.pid &&
				described.daemon.state === "ready"
			);
		}, 20_000);
		const last = await client.request({ op: "describe", name: NAME });
		expect({
			replaced,
			state: last.op === "describe" ? last.daemon.state : last.op,
			oldStillRunning: old?.status() === "running",
		}).toEqual({ replaced: true, state: "ready", oldStillRunning: false });
	});
}, 90_000);

it("never launches a detached replacement while the process it replaces still runs", async () => {
	await fixture(async ({ client, start, pin }) => {
		const initial = await start();
		const old = pin(initial.pid);
		const hold = holdTerminate(initial.pid);
		try {
			const phase = await client
				.request({ op: "mode", name: NAME, mode: "detached" })
				.then(result => result.op, held);
			const described = await client.request({ op: "describe", name: NAME });
			if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
			expect({
				phase,
				sameProcess: described.daemon.pid === initial.pid,
				// The detached spec is applied after the stop, so a held stop leaves the record as it was.
				detached: described.spec.detached,
				oldStillRunning: old?.status() === "running",
			}).toEqual({ phase: "held", sameProcess: true, detached: false, oldStillRunning: true });
		} finally {
			await hold.release();
		}
		const detached = await until(async () => {
			const described = await client.request({ op: "describe", name: NAME });
			return described.op === "describe" && described.spec.detached && described.daemon.pid !== initial.pid;
		}, 20_000);
		expect({ detached, oldStillRunning: old?.status() === "running" }).toEqual({
			detached: true,
			oldStillRunning: false,
		});
	});
}, 90_000);

it(
	"never leases or replaces a generation an open finds being retired",
	async () => {
		await fixture(async ({ client, spec, start, pin }) => {
			const initial = await start();
			const old = pin(initial.pid);
			const hold = holdTerminate(initial.pid, async target => {
				// This fixture execs its service in place and has no descendants to retire.
				if (target.status() === "running") target.killTree();
				return until(() => target.status() !== "running", BROKER_READ_BUDGET_MS);
			});
			/** The id of the open the caller stopped watching, so its own result can be read back below. */
			let openId: string | undefined;
			try {
				const stop = client
					.request({ op: "stop", name: NAME, timeoutMs: 2_000, id: initial.id })
					.then(result => result.op, held);
				const opening = client.request({ op: "open", spec, awaitReady: false, lease: true });
				const opened = await opening.then(
					result => (result.op === "open" ? { lease: result.lease, id: result.daemon.id } : result.op),
					(error: unknown) => {
						if (error instanceof DaemonOperationPendingError) openId = error.operationId;
						return held(error);
					},
				);
				const described = await readBroker(
					() => client.request({ op: "describe", name: NAME }),
					performance.now() + BROKER_READ_BUDGET_MS,
					NAME,
				);
				if (described.op !== "describe") throw new Error(`Unexpected daemon ${described.op} response`);
				expect({
					// The open queued behind the stop that holds the name; it took no lease on the retiring generation.
					opened,
					sameProcess: described.daemon.pid === initial.pid,
					state: described.daemon.state,
					oldStillRunning: old?.status() === "running",
				}).toEqual({ opened: "held", sameProcess: true, state: "stopping", oldStillRunning: true });
				await stop;
			} finally {
				await hold.release();
			}
			// The open that was told to wait goes on: its own result names the generation it ended up with, and the
			// lease it took is a real one, which this client gives back and the service's own stop then follows.
			const deadline = performance.now() + BROKER_READ_BUDGET_MS;
			const operationId = openId;
			const read =
				operationId === undefined
					? undefined
					: await readBroker(() => client.request({ op: "status", operationId }), deadline, "queued open");
			const eventual = read?.op === "open";
			const lease = read?.op === "open" ? read.lease : undefined;
			const releasing = lease === undefined ? undefined : (await client.request({ op: "release", lease })).op;
			const replaced = await until(async () => {
				const described = await readBroker(() => client.request({ op: "describe", name: NAME }), deadline, NAME);
				return (
					described.op === "describe" && described.daemon.pid !== undefined && described.daemon.pid !== initial.pid
				);
			}, deadline - performance.now());
			expect({ eventual, hasLease: lease !== undefined, releasing }).toEqual({
				eventual: true,
				hasLease: true,
				releasing: "release",
			});
			expect({ replaced, oldStillRunning: old?.status() === "running" }).toEqual({
				replaced: true,
				oldStillRunning: false,
			});
		});
	},
	LOADED_TEST_TIMEOUT_MS,
);

it("answers a ready wait and a replacing start while a pending kill is held", async () => {
	await fixture(async ({ client, spec, start }) => {
		const original = await start();
		const control = await client.request({ op: "wait", name: NAME, for: "ready", timeoutMs: 100 });
		expect(control.op === "wait" && control.timedOut).toBe(false);
		const startedAt = performance.now();
		// The daemon cannot be pinned for the first 250 ms of the stop, so its kill is made from a later pin.
		const pin = spyOn(Process, "fromPid").mockImplementation(pid =>
			pid === original.pid && performance.now() - startedAt < 250 ? null : nativePin(pid),
		);
		const hold = holdTerminate(original.pid);
		const stop = client
			.request({ op: "stop", name: NAME, timeoutMs: 5_000, id: original.id })
			.then(result => result.op, held);
		try {
			await hold.began;
			const began = performance.now();
			const since = (): number => Math.round(performance.now() - began);
			const waiting = client.request({ op: "wait", name: NAME, for: "ready", timeoutMs: 100 }).then(
				value => ({ answer: value, ms: since() }),
				(error: unknown) => ({ answer: held(error), ms: since() }),
			);
			const replacing = client
				.request({ op: "start", spec: { ...spec, ready: { log: "armed", timeoutMs: 50 } }, replace: true })
				.then(
					value => ({ answer: value.op, ms: since() }),
					(error: unknown) => ({ answer: held(error), ms: since() }),
				);
			const [waited, replaced] = await Promise.all([waiting, replacing]);
			const readyWait = typeof waited.answer === "string" ? undefined : waited.answer;
			// The ready wait is answered within its own window: a generation being retired is not ready, whatever
			// readiness it reached before, and the wait does not sit behind the kill. The replacing start queues
			// behind the stop and reports its phase.
			expect({
				wait: readyWait?.op ?? waited.answer,
				notReady: readyWait?.op === "wait" ? readyWait.timedOut : undefined,
				retiring: readyWait?.op === "wait" ? readyWait.daemon.state : undefined,
				waitPrompt: waited.ms < 5_000,
				start: replaced.answer,
				unresponsive: [waited.answer, replaced.answer].some(each => String(each).includes("unresponsive")),
			}).toEqual({
				wait: "wait",
				notReady: true,
				retiring: "stopping",
				waitPrompt: true,
				start: "held",
				unresponsive: false,
			});
			expect(await stop).toBe("held");
		} finally {
			pin.mockRestore();
			await hold.release();
		}
	});
}, 90_000);

it(
	"holds the name through the retired generation's writes, and says so",
	async () => {
		const deadline = performance.now() + BROKER_READ_BUDGET_MS;
		await fixture(async ({ client, spec, start, pin }) => {
			const initial = await start();
			const old = pin(initial.pid);
			const released = Promise.withResolvers<void>();
			const real = atomicFile.replaceFileWithRetry;
			const writes = spyOn(atomicFile, "replaceFileWithRetry").mockImplementation(async (temp, target) => {
				// Every metadata write of the retired generation waits, as a disk that has stopped answering would hold it.
				if (target.endsWith(DAEMON_META_FILE)) await released.promise;
				return real(temp, target);
			});
			try {
				const phase = await client.request({ op: "stop", name: NAME, timeoutMs: 2_000, id: initial.id }).then(
					result => result.op,
					error => settledPhase(client, error, deadline, phase => phase === "publishing"),
				);
				expect({ phase, oldStillRunning: old?.status() === "running" }).toEqual({
					phase: "publishing",
					oldStillRunning: false,
				});
				// The process is gone, but its record is not published, so the name is not free and no replacement starts.
				const replacing = await client.request({ op: "start", spec, replace: true, awaitReady: false }).then(
					result => result.op,
					error => settledPhase(client, error, deadline, () => true),
				);
				expect(HELD_PHASES).toContain(replacing);
			} finally {
				released.resolve();
				writes.mockRestore();
			}
			const replaced = await until(async () => {
				const described = await readBroker(() => client.request({ op: "describe", name: NAME }), deadline, NAME);
				return (
					described.op === "describe" && described.daemon.pid !== undefined && described.daemon.pid !== initial.pid
				);
			}, deadline - performance.now());
			expect(replaced).toBe(true);
		});
	},
	LOADED_TEST_TIMEOUT_MS,
);

/**
 * Replaces `IpcConnection.prototype.send` so that each frame `decide` returns a delay for reaches its peer that much
 * later, and each it returns `"drop"` for never does. Client and broker share this process, so both directions pass
 * through here: a broker answer carries `"ok":`, a request carries `"operation":`.
 */
function interceptFrames(decide: (payload: string) => number | "drop" | undefined) {
	const real = IpcConnection.prototype.send;
	return spyOn(IpcConnection.prototype, "send").mockImplementation(function (this: IpcConnection, payload: string) {
		const verdict = decide(payload);
		if (verdict === "drop") return true;
		if (verdict === undefined || verdict <= 0) return real.call(this, payload);
		setTimeout(() => real.call(this, payload), verdict);
		return true;
	});
}

async function outcome(request: Promise<{ op: string }>): Promise<{ answer: string; took: number; error?: unknown }> {
	const began = performance.now();
	try {
		return { answer: (await request).op, took: performance.now() - began };
	} catch (error) {
		return { answer: error instanceof Error ? error.message : String(error), took: performance.now() - began, error };
	}
}

it("calls the broker unresponsive, with the request it cannot account for, after the one reply deadline", async () => {
	await fixture(async ({ client, start }) => {
		await start();
		// Every answer of the broker is dropped; requests still reach it, so it keeps working unseen. The wait's own
		// window is far past the reply deadline, so the silence, not the caller's deadline, is what ends it.
		const silence = interceptFrames(payload => (payload.includes('"ok":') ? "drop" : undefined));
		const asked = { op: "wait", name: NAME, for: "exit", timeoutMs: 60_000 } as const;
		const seen = await outcome(client.request(asked));
		silence.mockRestore();
		const unresponsive = seen.error instanceof DaemonBrokerUnresponsiveError ? seen.error : undefined;
		expect({
			unresponsive: unresponsive !== undefined,
			names: unresponsive?.message.includes(unresponsive.requestId) ?? false,
			says: unresponsive?.message.includes("broker unresponsive; outcome unknown") ?? false,
			callerHadLonger: observationBudgetMs(asked) > DAEMON_REPLY_DEADLINE_MS,
			atTheDeadline: seen.took >= DAEMON_REPLY_DEADLINE_MS - 50 && seen.took < DAEMON_REPLY_DEADLINE_MS + 5_000,
		}).toEqual({ unresponsive: true, names: true, says: true, callerHadLonger: true, atTheDeadline: true });
		// The silence was the transport's, not the broker's: it answers again at once.
		const after = await client.request({ op: "ping" });
		expect(after.op).toBe("ping");
	});
}, 90_000);

it("waits for an answer the transport delivers late, inside the caller's own deadline", async () => {
	await fixture(async ({ client, start }) => {
		await start();
		// Each answer the broker sends in time reaches the client 3 s later. Answers arrived up to 8.2 s late on a loaded
		// machine while processes were being killed, with neither event loop blocked: a late answer is not a silent
		// broker, and the caller still has time for it.
		const late = interceptFrames(payload => (payload.includes('"ok":') ? 3_000 : undefined));
		const listed = await outcome(client.request({ op: "list" }));
		const described = await outcome(client.request({ op: "describe", name: NAME }));
		late.mockRestore();
		expect({ listed: listed.answer, described: described.answer }).toEqual({ listed: "list", described: "describe" });
	});
}, 60_000);

it("answers with no outcome at the caller's deadline when no answer came before it", async () => {
	await fixture(async ({ client, start }) => {
		await start();
		const silence = interceptFrames(payload => (payload.includes('"ok":') ? "drop" : undefined));
		// A wait of no time at all: the caller watches only its slack, which is shorter than the reply deadline.
		const asked = { op: "wait", name: NAME, for: "exit", timeoutMs: 0 } as const;
		const budget = observationBudgetMs(asked);
		const seen = await outcome(client.request(asked));
		silence.mockRestore();
		expect({
			unresponsive: seen.error instanceof DaemonBrokerUnresponsiveError,
			shorterThanTheDeadline: budget < DAEMON_REPLY_DEADLINE_MS,
			atTheCallersDeadline: seen.took >= budget - 50 && seen.took < budget + 3_000,
		}).toEqual({ unresponsive: true, shorterThanTheDeadline: true, atTheCallersDeadline: true });
	});
}, 60_000);

it("answers with the phase it last confirmed when the caller's deadline comes before the next answer", async () => {
	await fixture(async ({ client, start }) => {
		await start();
		// The broker's first answer arrives: the wait is `pending`. Every read after it goes unanswered.
		const reads = new Set<string>();
		const unread = interceptFrames(payload => {
			const decoded: { id?: string; ok?: boolean; operation?: { op?: string } } = JSON.parse(payload);
			if (decoded.operation?.op === "status" && decoded.id) reads.add(decoded.id);
			return decoded.ok !== undefined && decoded.id !== undefined && reads.has(decoded.id) ? "drop" : undefined;
		});
		const asked = { op: "wait", name: NAME, for: "exit", timeoutMs: 3_000 } as const;
		const budget = observationBudgetMs(asked);
		const seen = await outcome(client.request(asked));
		unread.mockRestore();
		const pending = seen.error instanceof DaemonOperationPendingError ? seen.error : undefined;
		expect({
			readsSent: reads.size > 0,
			lastPhase: pending?.phase,
			atTheCallersDeadline: seen.took >= budget - 50 && seen.took < budget + 3_000,
		}).toEqual({ readsSent: true, lastPhase: "working", atTheCallersDeadline: true });
	});
}, 60_000);

it("keeps a recovered name reserved when its terminate reports the tree not gone", async () => {
	// Recovery runs when a broker starts, so this one writes the record of a previous broker, whose process is still
	// running, and then starts the broker over it. Reaping such a record frees a name whose process is still there,
	// and the next start launches over it.
	using tempDir = TempDir.createSync("@omp-broker-recovery-");
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	const survivor = Bun.spawn(["/bin/sh", "-c", "trap '' TERM; echo armed; sleep 600"], {
		cwd: projectDir,
		stdout: "ignore",
		stderr: "ignore",
	});
	const alive = nativePin(survivor.pid);
	const spec: DaemonSpec = {
		name: NAME,
		application: "/bin/sh",
		args: ["-c", "echo armed; exec sleep 600"],
		env: {},
		cwd: projectDir,
		pty: false,
		ready: { log: "armed", timeoutMs: 1_500 },
		restart: "no",
		persist: false,
		detached: false,
	};
	const dir = path.join(runtimeDir, "daemons", NAME);
	await fs.mkdir(dir, { recursive: true });
	const now = Date.now();
	await Bun.write(path.join(dir, DAEMON_SPEC_FILE), JSON.stringify(spec));
	await Bun.write(
		path.join(dir, DAEMON_META_FILE),
		JSON.stringify({
			daemon: {
				name: NAME,
				id: crypto.randomUUID(),
				state: "running",
				pid: survivor.pid,
				processStart: alive?.startMark ?? undefined,
				createdAt: now,
				startedAt: now,
				restartCount: 0,
				outputBytes: 0,
				persist: false,
				detached: false,
			},
		}),
	);
	// The kill reports the tree not gone and leaves the process running, which is all its caller can know.
	const refused = spyOn(Process.prototype, "terminate").mockImplementation(async function (this: Process) {
		return this.pid !== survivor.pid;
	});
	const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
	const previousTitle = process.title;
	const broker = await startBroker(client, projectDir, runtimeDir);
	try {
		const described = await client.request({ op: "describe", name: NAME });
		const replacing = await client
			.request({ op: "start", spec, replace: true, awaitReady: false })
			.then(result => result.op, held);
		expect({
			// Not reaped: the record still names the generation whose process is there.
			reaped: described.op === "describe" && described.daemon.state === "exited",
			replacing,
			survivorStillRunning: alive?.status() === "running",
		}).toEqual({ reaped: false, replacing: "held", survivorStillRunning: true });
	} finally {
		refused.mockRestore();
	}
	// With the kill no longer refused, the retry through a pin ends the survivor and the replacement starts.
	const gone = await until(() => alive?.status() !== "running", 30_000);
	const replaced = await until(async () => {
		const described = await client.request({ op: "describe", name: NAME }).catch(() => undefined);
		return (
			described?.op === "describe" && described.daemon.pid !== undefined && described.daemon.pid !== survivor.pid
		);
	}, 30_000);
	expect({ gone, replaced }).toEqual({ gone: true, replaced: true });
	const started = await client.request({ op: "describe", name: NAME });
	await client.request({ op: "stop", name: NAME, timeoutMs: 1_000 }).catch(() => undefined);
	await client.request({ op: "shutdown" }).catch(() => undefined);
	client.close();
	await broker.finished;
	process.title = previousTitle;
	if (started.op === "describe" && started.daemon.pid !== undefined) {
		const leftover = nativePin(started.daemon.pid);
		if (leftover?.status() === "running") await nativeTerminate.call(leftover, KILL_NOW);
	}
	if (alive?.status() === "running") await nativeTerminate.call(alive, KILL_NOW);
}, 120_000);

it("ends a stop when the kill answers for the tree, not when the root exits", async () => {
	await fixture(async ({ client, spec, start }) => {
		const initial = await start();
		const hold = holdTerminate(initial.pid);
		const stop = client
			.request({ op: "stop", name: NAME, timeoutMs: 1_000, id: initial.id })
			.then(result => result.op, held);
		try {
			await hold.began;
			// The root goes while the kill is still walking the tree. The record settles on that exit, but the tree
			// the kill was sent to has not answered: children of this generation can still be there.
			process.kill(initial.pid, "SIGKILL");
			const settled = await until(async () => {
				const described = await client.request({ op: "describe", name: NAME });
				return described.op === "describe" && ["exited", "failed"].includes(described.daemon.state);
			}, 10_000);
			// The name is still this stop's: a replacement may not launch over a tree nobody has answered for.
			const replacing = await client
				.request({ op: "start", spec, replace: true, awaitReady: false })
				.then(result => result.op, held);
			expect({ settled, replacing }).toEqual({ settled: true, replacing: "held" });
		} finally {
			await hold.release();
		}
		// Once the kill answers, the stop ends and the name is free again.
		expect(await stop).toBe("held");
		const replaced = await until(async () => {
			const described = await client
				.request({ op: "start", spec, replace: true, awaitReady: false })
				.catch(() => undefined);
			return described?.op === "start";
		}, 20_000);
		expect(replaced).toBe(true);
	});
}, 90_000);

it("asks again for a pinned kill that answered the tree not gone, rather than holding the name on one answer", async () => {
	await fixture(async ({ client, start, pin }) => {
		const initial = await start();
		const alive = pin(initial.pid);
		let calls = 0;
		const refusing = spyOn(Process.prototype, "terminate").mockImplementation(async function (this: Process) {
			// The call reports the tree not gone and signals nothing, which is all its caller can know.
			if (this.pid !== initial.pid) return nativeTerminate.call(this);
			calls += 1;
			return false;
		});
		let phase: string;
		try {
			phase = await client
				.request({ op: "stop", name: NAME, timeoutMs: 1_000, id: initial.id })
				.then(result => result.op, held);
			// More than the one call the old stop made: an answer of "not gone" is retried while the process is
			// pinnable, or the name is held by a generation nobody asks about again.
			const asked = await until(() => calls > 1, 15_000);
			expect({ phase, asked, stillRunning: alive?.status() === "running" }).toEqual({
				phase: "held",
				asked: true,
				stillRunning: true,
			});
		} finally {
			refusing.mockRestore();
		}
		// With the kill no longer refusing, a retry ends the process and the name comes free.
		const gone = await until(() => alive?.status() !== "running", 30_000);
		const free = await until(async () => {
			const described = await client.request({ op: "describe", name: NAME }).catch(() => undefined);
			return described?.op === "describe" && ["exited", "failed"].includes(described.daemon.state);
		}, 30_000);
		expect({ gone, free }).toEqual({ gone: true, free: true });
	});
}, 90_000);

it("retires a service waiting in its restart backoff, and leaves nothing behind to relaunch it", async () => {
	await fixture(async ({ client, projectDir }) => {
		const crashing: DaemonSpec = {
			name: NAME,
			application: "/bin/sh",
			args: ["-c", "echo armed; exit 1"],
			env: {},
			cwd: projectDir,
			pty: false,
			ready: { log: "armed", timeoutMs: 1_000 },
			restart: "always",
			persist: false,
			detached: false,
		};
		await client.request({ op: "start", spec: crashing, awaitReady: false });
		// The process exits at once, and the record waits in its restart backoff with no process of its own.
		const backoff = await until(async () => {
			const described = await client.request({ op: "describe", name: NAME });
			return described.op === "describe" && described.daemon.state === "restarting";
		}, 15_000);
		const began = performance.now();
		const stopped = await client.request({ op: "stop", name: NAME, timeoutMs: 1_000 });
		const took = performance.now() - began;
		// Past every backoff this record could have armed: a relaunch of the generation this stop retired would
		// have run by now, and there is none to run.
		await Bun.sleep(4_000);
		const after = await client.request({ op: "describe", name: NAME });
		expect({
			backoff,
			// Answered from the record's own state, without waiting for a process that is already gone.
			stopped: stopped.op === "stop" ? stopped.daemon.state : stopped.op,
			prompt: took < 2_000,
			state: after.op === "describe" ? after.daemon.state : after.op,
			relaunched: after.op === "describe" ? after.daemon.pid !== undefined : undefined,
		}).toEqual({ backoff: true, stopped: "exited", prompt: true, state: "exited", relaunched: false });
	});
}, 90_000);

it("starts no service once the broker is shutting down, however far the start had got", async () => {
	await fixture(async ({ client, spec, start }) => {
		const initial = await start();
		const hold = holdTerminate(initial.pid);
		const stopping = client
			.request({ op: "stop", name: NAME, timeoutMs: 2_000, id: initial.id })
			.then(result => result.op, held);
		await hold.began;
		// Admitted while the held stop owns the name, so it is past its admission and waiting when the shutdown
		// begins: the fence it meets is the one before a process exists, not the one at the door.
		const starting = client.request({ op: "start", spec, replace: true, awaitReady: false }).then(
			result => `launched ${result.op}`,
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		await client.request({ op: "shutdown" }).catch(() => undefined);
		// The broker begins its shutdown shortly after it answers the request.
		await until(() => false, 300);
		await hold.release();
		const answer = await starting;
		expect({
			launched: answer.startsWith("launched"),
			says: answer.includes("shutting down"),
		}).toEqual({ launched: false, says: true });
		await stopping;
	});
}, 60_000);

it("reads a finished operation back as the generation it ran, after later traffic", async () => {
	await fixture(async ({ client, spec, start }) => {
		const initial = await start();
		const hold = holdTerminate(initial.pid);
		let operationId: string | undefined;
		try {
			const stop = client
				.request({ op: "stop", name: NAME, timeoutMs: 1_000, id: initial.id })
				.then(result => result.op, held);
			await hold.began;
			// The replacing start queues behind the held stop, so its own id is the one the asker is given.
			await client.request({ op: "start", spec, replace: true, awaitReady: false }).catch((error: unknown) => {
				if (error instanceof DaemonOperationPendingError) operationId = error.operationId;
			});
			expect(await stop).toBe("held");
		} finally {
			await hold.release();
		}
		const launched = await until(async () => {
			const described = await client.request({ op: "describe", name: NAME });
			return (
				described.op === "describe" && described.daemon.pid !== undefined && described.daemon.pid !== initial.pid
			);
		}, 30_000);
		const after = await client.request({ op: "describe", name: NAME });
		const replacementPid = after.op === "describe" ? after.daemon.pid : undefined;
		// Traffic that would push a short history out: the result a caller was told to read back is still there.
		for (let ping = 0; ping < 300; ping++) await client.request({ op: "ping" });
		await client.request({ op: "restart", name: NAME });
		const read = operationId === undefined ? undefined : await client.request({ op: "status", operationId });
		const current = await client.request({ op: "describe", name: NAME });
		expect({
			launched,
			readable: read?.op,
			// The saved result is that start's own launch, not whatever the record holds now.
			sameAsItsOwnLaunch: read?.op === "start" ? read.daemon.pid === replacementPid : undefined,
			replacedSince: current.op === "describe" ? current.daemon.pid !== replacementPid : undefined,
		}).toEqual({ launched: true, readable: "start", sameAsItsOwnLaunch: true, replacedSince: true });
	});
}, 120_000);

it("waits for a broker that answers no bounded reply, instead of calling it unresponsive", async () => {
	await fixture(async ({ start, projectDir, runtimeDir }) => {
		await start();
		const real = IpcConnection.prototype.send;
		// An older broker: it is told no reply window, so it answers when the work is done, and its ping
		// advertises nothing. Both halves are on the wire, which is where a version difference lives.
		const older = spyOn(IpcConnection.prototype, "send").mockImplementation(function (
			this: IpcConnection,
			payload: string,
		) {
			if (!payload.includes('"replyByMs"') && !payload.includes('"boundedReplies"')) {
				return real.call(this, payload);
			}
			const decoded: Record<string, unknown> = JSON.parse(payload);
			delete decoded.replyByMs;
			const result = decoded.result;
			if (result !== null && typeof result === "object") delete (result as Record<string, unknown>).boundedReplies;
			return real.call(this, JSON.stringify(decoded));
		});
		// A client of its own, so that what it learns about the broker it talks to is learned through the frames
		// above: a connection made before them has already heard this broker advertise bounded replies.
		const newer = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 5_000 });
		try {
			// A wait longer than the reply deadline: the service outlives it, so the answer comes when the wait's
			// own window runs out, 5 s after the reply deadline.
			const began = performance.now();
			const asked = { op: "wait", name: NAME, for: "exit", timeoutMs: DAEMON_REPLY_DEADLINE_MS + 5_000 } as const;
			const answer = await newer.request(asked).then(
				result => result.op,
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			const took = performance.now() - began;
			expect({
				answer,
				waited: took > DAEMON_REPLY_DEADLINE_MS,
				unresponsive: String(answer).includes("unresponsive"),
			}).toEqual({ answer: "wait", waited: true, unresponsive: false });
		} finally {
			newer.close();
			older.mockRestore();
		}
	});
}, 90_000);

it("returns the lease of an open it stops watching between two reads", async () => {
	await fixture(async ({ client, spec, start }) => {
		const initial = await start();
		const hold = holdTerminate(initial.pid);
		const real = IpcConnection.prototype.send;
		const releases: string[] = [];
		const watched = spyOn(IpcConnection.prototype, "send").mockImplementation(function (
			this: IpcConnection,
			payload: string,
		) {
			if (payload.includes('"op":"release"')) releases.push(payload);
			return real.call(this, payload);
		});
		const aborter = new AbortController();
		try {
			const stop = client
				.request({ op: "stop", name: NAME, timeoutMs: 1_000, id: initial.id })
				.then(result => result.op, held);
			await hold.began;
			const opened = client
				.request({ op: "open", spec, awaitReady: false, lease: true }, aborter.signal)
				.then(result => result.op, held);
			// Given up between two reads of its phase, which is where the caller's own abort lands.
			await Bun.sleep(300);
			aborter.abort();
			expect(await opened).toContain("abort");
			expect(await stop).toBe("held");
		} finally {
			await hold.release();
		}
		// The open goes on and takes its lease; nobody but this client can give it back.
		const returned = await until(() => releases.length > 0, 30_000);
		watched.mockRestore();
		expect(returned).toBe(true);
	});
}, 90_000);

it(
	"keeps the name of a retired generation whose metadata write fails",
	async () => {
		const deadline = performance.now() + BROKER_READ_BUDGET_MS;
		await fixture(async ({ client, spec, start, pin, runtimeDir }) => {
			const initial = await start();
			const old = pin(initial.pid);
			const real = atomicFile.replaceFileWithRetry;
			let failing = true;
			const writes = spyOn(atomicFile, "replaceFileWithRetry").mockImplementation(async (temp, target) => {
				// Every metadata write fails, as a full disk would fail it.
				if (failing && target.endsWith(DAEMON_META_FILE)) throw new Error("No space left on device");
				return real(temp, target);
			});
			try {
				const phase = await client.request({ op: "stop", name: NAME, timeoutMs: 2_000, id: initial.id }).then(
					result => result.op,
					error => settledPhase(client, error, deadline, phase => phase === "publishing"),
				);
				const onDisk = await fs
					.readFile(path.join(runtimeDir, "daemons", NAME, DAEMON_META_FILE), "utf8")
					.catch(() => undefined);
				expect({
					// Not `stop`: the process is gone, but nothing a successor can read says so.
					phase,
					gone: old?.status() !== "running",
					onDiskSaysStopped: onDisk === undefined ? undefined : onDisk.includes('"state":"exited"'),
				}).toEqual({ phase: "publishing", gone: true, onDiskSaysStopped: false });
			} finally {
				failing = false;
			}
			// Once the disk answers again, the write lands and the name is free.
			const published = await until(async () => {
				const described = await readBroker(() => client.request({ op: "describe", name: NAME }), deadline, NAME);
				return described.op === "describe" && ["exited", "failed"].includes(described.daemon.state);
			}, deadline - performance.now());
			const replacing = await client.request({ op: "start", spec, replace: true, awaitReady: false }).then(
				result => result.op,
				error => settledPhase(client, error, deadline),
			);
			writes.mockRestore();
			expect({ published, replacing }).toEqual({ published: true, replacing: "start" });
		});
	},
	LOADED_TEST_TIMEOUT_MS,
);

/**
 * A service with a child of its root that ignores TERM. Its pid is written to `pidFile`. A kill that ends only the
 * root leaves it running, reparented, where no walk from the root can find it again. The child writes nowhere, so
 * the root's own exit closes the log pipes and settles the record: once the root is gone, only the stop's reading
 * of the tree holds the name for the child, never an output pipe the child keeps open.
 */
function specWithChild(spec: DaemonSpec, pidFile: string): DaemonSpec {
	return {
		...spec,
		args: [
			"-c",
			`sh -c "trap '' TERM; exec sleep 600" </dev/null >/dev/null 2>&1 & echo $! > ${pidFile}; echo armed; exec sleep 600`,
		],
	};
}

/** Starts `withChild` and returns its id, its root's pid and the child, pinned for the test's own reads. */
async function startWithChild(
	client: DaemonBrokerClient,
	withChild: DaemonSpec,
	pidFile: string,
	pin: Fixture["pin"],
): Promise<{ id: string; rootPid: number; child: Process }> {
	const started = await client.request({ op: "start", spec: withChild });
	if (started.op !== "start" || started.daemon.pid === undefined) throw new Error("The service did not start");
	expect(
		await until(
			async () => (await Bun.file(pidFile).exists()) && (await Bun.file(pidFile).text()).trim() !== "",
			10_000,
		),
	).toBe(true);
	const child = pin(Number((await Bun.file(pidFile).text()).trim()));
	if (!child) throw new Error("The child could not be pinned");
	return { id: started.daemon.id, rootPid: started.daemon.pid, child };
}

/**
 * The id of the generation the broker records for the service now, read until a read is answered. These rows ask
 * what the broker did, not what one reply said: on a loaded machine a reply can be late, and a late reply is not
 * the event under test.
 */
async function recordedId(client: DaemonBrokerClient): Promise<string | undefined> {
	for (let attempt = 0; attempt < 20; attempt++) {
		const described = await client.request({ op: "describe", name: NAME }).catch(() => undefined);
		if (described?.op === "describe") return described.daemon.id;
	}
	return undefined;
}

/** Whether the broker records a generation other than `id` for the service within `withinMs`. */
async function replacedWithin(client: DaemonBrokerClient, id: string, withinMs: number): Promise<boolean> {
	return until(async () => {
		const now = await recordedId(client);
		return now !== undefined && now !== id;
	}, withinMs);
}

it("kills a child its root's kill left behind before it lets a replacement launch", async () => {
	await fixture(async ({ client, spec, pin, projectDir }) => {
		const pidFile = path.join(projectDir, "child.pid");
		const withChild = specWithChild(spec, pidFile);
		const { id, rootPid, child } = await startWithChild(client, withChild, pidFile, pin);
		// A kill that ends the root alone and reports the tree not gone, as a call does when a process of the tree
		// outlives it. The root's exit settles the record and the root can no longer be walked, so the child is
		// left for whatever the broker kept of the tree.
		// For its first 1.5 s, every kill of the child misses it, so the name is held only by reading the child.
		const childSurvivesUntil = performance.now() + 1_500;
		spyOn(Process.prototype, "terminate").mockImplementation(function (this: Process, options) {
			if (this.pid === child.pid && performance.now() < childSurvivesUntil) return Promise.resolve(false);
			if (this.pid !== rootPid) return nativeTerminate.call(this, options);
			process.kill(rootPid, "SIGKILL");
			return Promise.resolve(false);
		});
		const stop = client.request({ op: "stop", name: NAME, timeoutMs: 0 }).catch(() => undefined);
		const replacing = client
			.request({ op: "start", spec: withChild, replace: true, awaitReady: false })
			.catch(() => undefined);
		// The child is read the moment the replacement is first seen in the record. Nothing in this test kills it
		// after that, so a child still running then was running when the replacement launched.
		let childRunningWhenReplaced: boolean | undefined;
		const replaced = await until(async () => {
			const now = await recordedId(client);
			if (now === undefined || now === id) return false;
			childRunningWhenReplaced = child.status() === "running";
			return true;
		}, 60_000);
		await Promise.all([stop, replacing]);
		expect({ replaced, childRunningWhenReplaced }).toEqual({ replaced: true, childRunningWhenReplaced: false });
	});
}, 120_000);

it("keeps the name while a kill made through a later pin is still running", async () => {
	await fixture(async ({ client, spec, pin, projectDir }) => {
		const pidFile = path.join(projectDir, "child.pid");
		const withChild = specWithChild(spec, pidFile);
		const { id, rootPid, child } = await startWithChild(client, withChild, pidFile, pin);
		// The root cannot be pinned when the stop asks for it, so the kill is left for a later pin. That kill ends
		// the root alone and then answers nothing: while it runs, no reading of the root speaks for the tree.
		const unpinnable = spyOn(Process, "fromPid").mockImplementation(pid => (pid === rootPid ? null : nativePin(pid)));
		const answer = Promise.withResolvers<boolean>();
		const began = Promise.withResolvers<void>();
		spyOn(Process.prototype, "terminate").mockImplementation(function (this: Process, options) {
			if (this.pid !== rootPid) return nativeTerminate.call(this, options);
			began.resolve();
			process.kill(rootPid, "SIGKILL");
			return answer.promise;
		});
		const stop = client.request({ op: "stop", name: NAME, timeoutMs: 0 }).catch(() => undefined);
		await Bun.sleep(300);
		unpinnable.mockRestore();
		await began.promise;
		const replacing = client
			.request({ op: "start", spec: withChild, replace: true, awaitReady: false })
			.catch(() => undefined);
		// The replies are awaited, then the record is read for 3 s more: a replacement launched while the kill is held
		// shows within that, even where its reply came back before it launched.
		await Promise.all([stop, replacing]);
		expect({
			replacedWhileHeld: await replacedWithin(client, id, 3_000),
			childRunning: child.status() === "running",
		}).toEqual({
			replacedWhileHeld: false,
			childRunning: true,
		});
		// The kill answers "not gone"; with its root gone, the child the later pin read before killing is what is
		// killed next, and only then does the name go.
		answer.resolve(false);
		expect(await until(() => child.status() !== "running", 30_000)).toBe(true);
		expect(await replacedWithin(client, id, 30_000)).toBe(true);
	});
}, 120_000);

it("keeps the name while a kill is still running, though nothing read of the tree names a survivor", async () => {
	await fixture(async ({ client, spec, pin, projectDir }) => {
		const pidFile = path.join(projectDir, "child.pid");
		const withChild = specWithChild(spec, pidFile);
		const { id, rootPid, child } = await startWithChild(client, withChild, pidFile, pin);
		// No descendant is read before the kill, as when the root forks one after the read: nothing the broker kept
		// of the tree names the child. The kill ends the root and goes on walking the tree; until it answers, it is
		// the only thing that speaks for the child.
		spyOn(Process.prototype, "children").mockReturnValue([]);
		const answer = Promise.withResolvers<boolean>();
		spyOn(Process.prototype, "terminate").mockImplementation(function (this: Process, options) {
			if (this.pid !== rootPid) return nativeTerminate.call(this, options);
			process.kill(rootPid, "SIGKILL");
			return answer.promise;
		});
		const stop = client.request({ op: "stop", name: NAME, timeoutMs: 0 }).catch(() => undefined);
		const replacing = client
			.request({ op: "start", spec: withChild, replace: true, awaitReady: false })
			.catch(() => undefined);
		const rootExitRecorded = await until(async () => {
			const described = await client.request({ op: "describe", name: NAME }).catch(() => undefined);
			return (
				described?.op === "describe" &&
				(described.daemon.id !== id || ["exited", "failed"].includes(described.daemon.state))
			);
		}, 30_000);
		await Promise.all([stop, replacing]);
		expect({
			rootExitRecorded,
			replacedWhileHeld: await replacedWithin(client, id, 3_000),
			childRunning: child.status() === "running",
		}).toEqual({
			rootExitRecorded: true,
			replacedWhileHeld: false,
			childRunning: true,
		});
		// The kill's walk reaches the child and the kill answers for the tree; only then does the name go.
		await nativeTerminate.call(child, KILL_NOW);
		answer.resolve(true);
		expect(await replacedWithin(client, id, 30_000)).toBe(true);
	});
}, 120_000);

it("estimates no less time for an open, a restart or a mode change than before the estimate existed", () => {
	const spec: DaemonSpec = {
		name: NAME,
		application: "/bin/sh",
		args: ["-c", "sleep 600"],
		env: {},
		cwd: "/tmp",
		pty: false,
		restart: "no",
		persist: false,
		detached: false,
	};
	const waiting: DaemonSpec = { ...spec, ready: { log: "armed", timeoutMs: 30_000 } };
	expect({
		open: observationBudgetMs({ op: "open", spec, awaitReady: false, lease: true }),
		openReplacing: observationBudgetMs({ op: "open", spec, awaitReady: false, lease: true, replace: true }),
		// What `requestTimeoutMs` gave an open on the parent commit: its readiness window and 30 s on top of it.
		openWaiting: observationBudgetMs({ op: "open", spec: waiting, lease: true }),
		startWaiting: observationBudgetMs({ op: "start", spec: waiting }),
		restart: observationBudgetMs({ op: "restart", name: NAME }),
		mode: observationBudgetMs({ op: "mode", name: NAME, mode: "detached" }),
	}).toEqual({
		open: 30_000,
		openReplacing: 32_000,
		openWaiting: 60_000,
		startWaiting: 35_000,
		restart: 30_000,
		mode: 30_000,
	});
});
