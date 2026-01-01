// Integration test: real timers are required (ts-no-test-timers exception). A broker of a build without the
// native scope lock is a real Unix-socket listener here, with a real child process and the record a previous
// broker wrote for it. The contender is the real startup path in this process, and its bind is the real native
// bind. Each row asks what the contender changed in a scope another server still serves: nothing may be written,
// and no child may be signalled, until the contender holds the endpoint itself. Since it binds before it recovers
// the records a previous broker left, the last row asks that a request made meanwhile waits for them.
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { FileLock, IpcConnection, IpcServer, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import type { DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import { logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { type DaemonBrokerStartOptions, startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint, probeBrokerEndpoint } from "../../src/launch/paths";
import { DAEMON_IDLE_GRACE_ENV, DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";

const TOKEN = "legacy-endpoint-token";
const RECORD = "legacy-child";

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/** Run the real startup path on this scope, settling into a value so a rejection is asserted, never unhandled. */
function startContender(
	projectDir: string,
	runtimeDir: string,
	options: DaemonBrokerStartOptions = {},
): Promise<unknown> {
	const saved = [DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV, DAEMON_IDLE_GRACE_ENV].map(
		name => [name, process.env[name]] as const,
	);
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = "60000";
	const started = startDaemonBrokerFromEnvironment(options);
	for (const [name, value] of saved) restoreEnv(name, value);
	return started.then(
		() => "resolved",
		(error: unknown) => error,
	);
}

/** The callback the broker registers for process cleanup: what a SIGTERM runs to shut it down. */
function captureBrokerShutdown(): () => Promise<void> {
	let shutdown: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
	const register = postmortem.register.bind(postmortem);
	spyOn(postmortem, "register").mockImplementation((...args: Parameters<typeof postmortem.register>) => {
		if (args[0] === "daemon-broker") shutdown = args[1];
		return register(...args);
	});
	return async () => {
		if (!shutdown) throw new Error("the broker registered no shutdown callback");
		await shutdown(postmortem.Reason.SIGTERM);
	};
}

/**
 * Whether a real client can still connect to `endpoint`: `true`, or the code of the last error. A missing socket
 * (ENOENT) fails at once. Any other error is asked again for up to 1 s, since a live listener whose accept queue is
 * full refuses a connection for a moment (Bun's `node:net` reports it as ECONNREFUSED on Linux).
 */
async function acceptsConnection(endpoint: string): Promise<true | string> {
	const deadline = performance.now() + 1_000;
	for (;;) {
		const { promise, resolve } = Promise.withResolvers<true | string>();
		const socket = net.createConnection(endpoint);
		const finish = (outcome: true | string): void => {
			socket.destroy();
			resolve(outcome);
		};
		socket.once("connect", () => finish(true));
		socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code ?? String(error)));
		const outcome = await promise;
		if (outcome === true || outcome === "ENOENT" || performance.now() >= deadline) return outcome;
		await Bun.sleep(50);
	}
}

/** A live child of its own process group, as a previous broker's non-detached daemon, with its record. */
async function seedRunningChild(
	runtimeDir: string,
	cwd: string,
): Promise<Bun.Subprocess<"ignore", "ignore", "ignore">> {
	// Its own OS process group: recovery signals a record's whole group, which must not be this test's.
	const child = Bun.spawn(["sleep", "3600"], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const pin = Process.fromPid(child.pid);
	const mark = pin?.startMark;
	if (typeof mark !== "string") {
		child.kill("SIGKILL");
		throw new Error(`UNKNOWN: the seeded child ${child.pid} could not be pinned`);
	}
	const spec: DaemonSpec = {
		name: RECORD,
		application: "sleep",
		args: ["3600"],
		env: {},
		cwd,
		pty: false,
		restart: "no",
		persist: false,
		detached: false,
	};
	const daemon: DaemonSnapshot = {
		name: RECORD,
		id: RECORD,
		state: "running",
		pid: child.pid,
		// The child's kernel start mark, as a broker records it at spawn: recovery kills a non-detached
		// daemon only through a pin whose mark matches, never by its bare pid.
		processStart: mark,
		createdAt: 1,
		startedAt: 1,
		restartCount: 0,
		outputBytes: 0,
		persist: false,
		detached: false,
	};
	const dir = path.join(runtimeDir, "daemons", RECORD);
	await Bun.write(path.join(dir, "spec.json"), JSON.stringify(spec));
	await Bun.write(path.join(dir, "meta.json"), JSON.stringify({ daemon }));
	return child;
}

function recordState(runtimeDir: string): DaemonSnapshot["state"] {
	const meta = JSON.parse(readFileSync(path.join(runtimeDir, "daemons", RECORD, "meta.json"), "utf8")) as {
		daemon: DaemonSnapshot;
	};
	return meta.daemon.state;
}

interface Scope {
	projectDir: string;
	runtimeDir: string;
	endpoint: string;
	child: Bun.Subprocess<"ignore", "ignore", "ignore">;
	lease: string;
}

/** A scope another broker owns: its token, the lease bytes `lease`, and a live child with its record. */
async function scopeOf(tempDir: TempDir, lease: string): Promise<Scope> {
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	await fs.mkdir(runtimeDir, { mode: 0o700 });
	await fs.writeFile(path.join(runtimeDir, "broker.pid"), lease, { mode: 0o600 });
	await fs.writeFile(path.join(runtimeDir, "broker.token"), TOKEN, { mode: 0o600 });
	// The older build's lock is its own; this scope is held by nothing the native lock can see.
	expect(FileLock.isHeld(path.join(runtimeDir, "broker.pid"))).toBe(false);
	const child = await seedRunningChild(runtimeDir, projectDir);
	return { projectDir, runtimeDir, endpoint: daemonBrokerEndpoint(runtimeDir), child, lease };
}

/** What the scope holds now: the lease bytes, the child's state, and the state its record records. */
async function stateOf(scope: Scope): Promise<{ lease: string; child: ProcessStatus | undefined; record: string }> {
	return {
		lease: await fs.readFile(path.join(scope.runtimeDir, "broker.pid"), "utf8").catch(() => "<no broker.pid>"),
		child: Process.fromPid(scope.child.pid)?.status(),
		record: recordState(scope.runtimeDir),
	};
}

// The endpoint check's own rows: its retry must never hide an endpoint that is gone.
describe.skipIf(process.platform === "win32")("the endpoint check these rows use", () => {
	async function timed(endpoint: string): Promise<{ outcome: true | string; ms: number }> {
		const started = performance.now();
		const outcome = await acceptsConnection(endpoint);
		return { outcome, ms: performance.now() - started };
	}

	it("fails at once, with ENOENT, where no socket exists", async () => {
		using tempDir = TempDir.createSync("@omp-endpoint-check-gone-");
		const { outcome, ms } = await timed(path.join(tempDir.path(), "gone.sock"));

		// A retry would take the whole 1 s window.
		expect({ outcome, atOnce: ms < 500 }).toEqual({ outcome: "ENOENT", atOnce: true });
	});

	it("(control) asks again for 1 s where a file that is no socket refuses it", async () => {
		using tempDir = TempDir.createSync("@omp-endpoint-check-refused-");
		const endpoint = path.join(tempDir.path(), "plain-file");
		await fs.writeFile(endpoint, "");
		const { outcome, ms } = await timed(endpoint);

		expect({
			refused: typeof outcome === "string" && outcome !== "ENOENT",
			retriedForTheWindow: ms >= 1_000,
		}).toEqual({ refused: true, retriedForTheWindow: true });
	});
});

describe.skipIf(process.platform === "win32")("a daemon broker contending for a scope another server serves", () => {
	const previousTitle = process.title;
	let legacy: IpcServer | undefined;
	let children: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];

	afterEach(async () => {
		mock.restore();
		await legacy?.close();
		legacy = undefined;
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child.exited;
		}
		children = [];
		process.title = previousTitle;
	});

	// A broker of a build without the native lock: a real listener on the endpoint, whose broker.pid names a live
	// process other than the contender (the control), or cannot be decoded.
	for (const [kind, leaseOf] of [
		["names a live process (control)", (pid: number) => JSON.stringify({ pid })],
		["cannot be decoded", () => '{"pid":'],
	] as const) {
		it(`steps back from a live endpoint whose broker.pid ${kind}, and leaves its lease and its child`, async () => {
			using tempDir = TempDir.createSync("@omp-legacy-endpoint-");
			const stranger = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			children.push(stranger);
			const scope = await scopeOf(tempDir, leaseOf(stranger.pid));
			children.push(scope.child);
			legacy = await IpcServer.listen(scope.endpoint, { framing: "lines", maxFrameBytes: 4096 }, socket =>
				socket.destroy(),
			);
			// The instrument: the endpoint really answers, so only a contender that asks it can see this broker.
			expect(await probeBrokerEndpoint(scope.endpoint)).toBe("live");
			const binds: unknown[] = [];
			const listen = IpcServer.listen.bind(IpcServer);
			spyOn(IpcServer, "listen").mockImplementation(async (...args: Parameters<typeof IpcServer.listen>) => {
				binds.push(args[0]);
				return listen(...args);
			});

			const settled = await startContender(scope.projectDir, scope.runtimeDir);

			// It asked the endpoint and stepped back: it never even tried to bind it.
			expect({
				settled,
				...(await stateOf(scope)),
				signal: scope.child.signalCode,
				binds,
				endpoint: await acceptsConnection(scope.endpoint),
			}).toEqual({
				settled: "resolved",
				lease: scope.lease,
				child: ProcessStatus.Running,
				record: "running",
				signal: null,
				binds: [],
				endpoint: true,
			});
		}, 20_000);
	}

	// The contender reaches its own bind and finds the endpoint served: the bind is refused (EADDRINUSE).
	for (const [kind, lease, servedBefore] of [
		// Undecodable, so the contender asks the endpoint; nothing answers there until just before its own bind.
		["another server takes the endpoint just before its own bind", '{"pid":', false],
		// Its own pid skips the endpoint check, as a lease from another PID namespace or boot can name it.
		["its broker.pid names its own pid and the endpoint is served", JSON.stringify({ pid: process.pid }), true],
	] as const) {
		it(`reports and changes nothing when ${kind}`, async () => {
			using tempDir = TempDir.createSync("@omp-legacy-endpoint-race-");
			const scope = await scopeOf(tempDir, lease);
			children.push(scope.child);
			const serve = IpcServer.listen.bind(IpcServer);
			const serveLegacy = async (): Promise<void> => {
				legacy = await serve(scope.endpoint, { framing: "lines", maxFrameBytes: 4096 }, socket => socket.destroy());
			};
			if (servedBefore) await serveLegacy();
			const warnings: { message: string; context?: Record<string, unknown> }[] = [];
			spyOn(logger, "warn").mockImplementation((message: string, context) => {
				warnings.push({ message, context });
			});
			const binds: unknown[] = [];
			spyOn(IpcServer, "listen").mockImplementation(async (...args: Parameters<typeof IpcServer.listen>) => {
				binds.push(args[0]);
				// The older build binds between this contender's endpoint check and its own bind.
				if (!legacy) await serveLegacy();
				return serve(...args);
			});

			const settled = await startContender(scope.projectDir, scope.runtimeDir);

			// The instrument: the contender did reach its own bind, and the endpoint it found is the other server's.
			expect({
				binds,
				settled,
				...(await stateOf(scope)),
				signal: scope.child.signalCode,
				endpoint: await acceptsConnection(scope.endpoint),
			}).toEqual({
				binds: [scope.endpoint],
				settled: "resolved",
				lease: scope.lease,
				child: ProcessStatus.Running,
				record: "running",
				signal: null,
				endpoint: true,
			});
			expect(warnings.filter(warning => warning.message.startsWith("Daemon broker did not start"))).toEqual([
				{
					message: "Daemon broker did not start: another process serves its endpoint",
					context: { endpoint: scope.endpoint, error: expect.stringContaining("live listener") },
				},
			]);
		}, 20_000);
	}

	it("(control) takes a free scope: it binds, records its own broker.pid, and recovers the child", async () => {
		using tempDir = TempDir.createSync("@omp-legacy-endpoint-free-");
		const scope = await scopeOf(tempDir, '{"pid":');
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const listening = Promise.withResolvers<void>();

		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
		await listening.promise;
		const leaseWhileServing = JSON.parse(await fs.readFile(path.join(scope.runtimeDir, "broker.pid"), "utf8")) as {
			pid?: number;
		};
		const endpointWhileServing = await acceptsConnection(scope.endpoint);
		await shutdown();
		const outcome = await settled;
		// The instrument's own control: it reports an endpoint nothing serves any more.
		const endpointAfter = await acceptsConnection(scope.endpoint);

		expect({
			settled: outcome,
			pid: leaseWhileServing.pid,
			endpoint: endpointWhileServing,
			refusedAfter: endpointAfter !== true,
			childRunning: Process.fromPid(scope.child.pid)?.status() === ProcessStatus.Running,
			record: recordState(scope.runtimeDir),
			leaseAfter: await fs.exists(path.join(scope.runtimeDir, "broker.pid")),
		}).toEqual({
			settled: "resolved",
			pid: process.pid,
			endpoint: true,
			refusedAfter: true,
			childRunning: false,
			record: "exited",
			leaseAfter: false,
		});
	}, 20_000);

	// The bind now comes before recovery, so a client can connect while recovery still adopts the previous
	// broker's records: its request must be answered with them, not with an empty scope.
	it("answers a request made while it recovers only once the record is recovered", async () => {
		using tempDir = TempDir.createSync("@omp-legacy-endpoint-gate-");
		const scope = await scopeOf(tempDir, '{"pid":');
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		// Recovery's terminate of the child is held, so recovery is in flight while the endpoint is bound.
		const recovering = Promise.withResolvers<void>();
		const finishRecovery = Promise.withResolvers<void>();
		const fromPid = Process.fromPid.bind(Process);
		spyOn(Process, "fromPid").mockImplementation((pid: number) => {
			const processRef = fromPid(pid);
			if (!processRef || pid !== scope.child.pid) return processRef;
			const terminate = processRef.terminate.bind(processRef);
			spyOn(processRef, "terminate").mockImplementation(async (...args: Parameters<Process["terminate"]>) => {
				recovering.resolve();
				await finishRecovery.promise;
				return terminate(...args);
			});
			return processRef;
		});

		const settled = startContender(scope.projectDir, scope.runtimeDir);
		let client: net.Socket | undefined;
		try {
			await recovering.promise;
			// The endpoint is bound by now: a broker that recovers before its bind refuses this connect.
			client = net.createConnection(scope.endpoint);
			const answer = Promise.withResolvers<string>();
			let received = "";
			client.on("data", chunk => {
				received += chunk.toString();
				const end = received.indexOf("\n");
				if (end >= 0) answer.resolve(received.slice(0, end));
			});
			client.once("error", error => answer.resolve(JSON.stringify({ ok: false, error: error.message })));
			client.once("close", () => answer.resolve(JSON.stringify({ ok: false, error: "closed unanswered" })));
			client.write(`${JSON.stringify({ id: "list", token: TOKEN, operation: { op: "list" } })}\n`);
			// A broker that answers before recovery ends answers within this; one that waits does not.
			const whileRecovering = await Promise.race([
				answer.promise.then(() => "answered"),
				Bun.sleep(1_000).then(() => "waited"),
			]);
			finishRecovery.resolve();
			const response = JSON.parse(await answer.promise) as {
				ok?: boolean;
				error?: string;
				result?: { daemons?: DaemonSnapshot[] };
			};

			expect({
				whileRecovering,
				ok: response.ok,
				error: response.error,
				daemons: response.result?.daemons?.map(daemon => [daemon.name, daemon.state]),
			}).toEqual({ whileRecovering: "waited", ok: true, error: undefined, daemons: [[RECORD, "exited"]] });
		} finally {
			finishRecovery.resolve();
			client?.destroy();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);
});

const NO_START = { startBroker: false };
const CLOSED = "its connection closed";
const LATE = "its caller's 5010 ms deadline passed";

/** Recovery's terminate of `childPid` waits for `release`, so recovery is in flight while the endpoint is bound. */
function holdRecovery(childPid: number): { entered: Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const fromPid = Process.fromPid.bind(Process);
	spyOn(Process, "fromPid").mockImplementation((pid: number) => {
		const processRef = fromPid(pid);
		if (!processRef || pid !== childPid) return processRef;
		const terminate = processRef.terminate.bind(processRef);
		spyOn(processRef, "terminate").mockImplementation(async (...args: Parameters<Process["terminate"]>) => {
			entered.resolve();
			await released.promise;
			return terminate(...args);
		});
		return processRef;
	});
	return { entered: entered.promise, release: () => released.resolve() };
}

function captureWarnings(): { message: string; context?: Record<string, unknown> }[] {
	const warnings: { message: string; context?: Record<string, unknown> }[] = [];
	spyOn(logger, "warn").mockImplementation((message: string, context) => {
		warnings.push({ message, context });
	});
	return warnings;
}

/** Settles once the broker has handled the close of the connection whose request names `marker`. */
function brokerSeesClose(marker: string): Promise<void> {
	const closed = Promise.withResolvers<void>();
	const start = IpcConnection.prototype.start;
	spyOn(IpcConnection.prototype, "start").mockImplementation(function (
		this: IpcConnection,
		onLine: (line: string) => void,
		onClose: (reason: string | null) => void,
	) {
		// Only a request carries the token: the client's own end reads answers, never one.
		let carried = false;
		start.call(
			this,
			line => {
				if (line.includes('"token"') && line.includes(marker)) carried = true;
				onLine(line);
			},
			reason => {
				onClose(reason);
				if (carried) closed.resolve();
			},
		);
	});
	return closed.promise;
}

/** Polls the record the broker wrote until it reads `state`, for at most 1.5 s; the last state it read. */
async function storedState(runtimeDir: string, state: string): Promise<string> {
	const deadline = performance.now() + 1_500;
	let stored = recordState(runtimeDir);
	while (stored !== state && performance.now() < deadline) {
		await Bun.sleep(20);
		stored = recordState(runtimeDir);
	}
	return stored;
}

describe.skipIf(process.platform === "win32")("a daemon broker recovering the records a previous broker left", () => {
	const previousTitle = process.title;
	let children: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];

	afterEach(async () => {
		mock.restore();
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child.exited;
		}
		children = [];
		process.title = previousTitle;
	});

	// A live child it cannot pin (no descriptor left: Process.fromPid gives null) is asked with signal 0. Only
	// ESRCH says that no process holds its pid. A refusal says one does: the child is supervised, not reaped.
	for (const [kind, refusal, state] of [
		["reaches it (control)", undefined, "running"],
		["is refused with EPERM", "EPERM", "running"],
		["is refused with EINVAL", "EINVAL", "running"],
		["finds no process, ESRCH (control)", "ESRCH", "exited"],
	] as const) {
		const verb = state === "running" ? "keeps supervising" : "reaps";
		it(`${verb} a live child it cannot pin when signal 0 ${kind}`, async () => {
			using tempDir = TempDir.createSync("@omp-recovery-unpinned-");
			const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
			children.push(scope.child);
			const shutdown = captureBrokerShutdown();
			const warnings = captureWarnings();
			const fromPid = Process.fromPid.bind(Process);
			spyOn(Process, "fromPid").mockImplementation((pid: number) => (pid === scope.child.pid ? null : fromPid(pid)));
			const kill = process.kill.bind(process);
			let probes = 0;
			spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
				if (pid === scope.child.pid && signal === 0) {
					probes++;
					if (refusal) throw Object.assign(new Error(`kill: ${refusal}`), { code: refusal });
				}
				return kill(pid, signal);
			});
			const listening = Promise.withResolvers<void>();
			const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
			const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
			try {
				await listening.promise;
				const listed = await client.request({ op: "list" }, undefined, NO_START);
				const sent =
					state === "running"
						? await client.request({ op: "send", name: RECORD, signal: "SIGTERM" }, undefined, NO_START).then(
								() => "sent",
								(error: Error) => error.message,
							)
						: undefined;
				const row = listed.op === "list" ? listed.daemons.find(daemon => daemon.name === RECORD) : undefined;

				// The instrument: the broker asked the kernel, and the child really runs.
				expect({ asked: probes > 0, running: fromPid(scope.child.pid)?.status() }).toEqual({
					asked: true,
					running: ProcessStatus.Running,
				});
				expect({
					listed: row?.state,
					stored: await storedState(scope.runtimeDir, state),
					signal: scope.child.signalCode,
					sent,
					warned: warnings.filter(warning => warning.message.startsWith("Daemon broker may not signal")),
				}).toEqual({
					listed: state,
					stored: state,
					signal: null,
					sent:
						state === "exited"
							? undefined
							: refusal === undefined
								? `Daemon ${RECORD} runs, but cannot be pinned to signal it now`
								: `Daemon ${RECORD} runs, but this broker may not signal it (${refusal})`,
					warned:
						refusal === "EPERM" || refusal === "EINVAL"
							? [
									{
										message:
											"Daemon broker may not signal a recovered daemon, which runs: it keeps supervising it",
										context: { name: RECORD, pid: scope.child.pid, error: refusal },
									},
								]
							: [],
				});
			} finally {
				client.close();
				// Shutdown then pins and stops the child through the real process table.
				mock.restore();
				await shutdown();
			}
			expect(await settled).toBe("resolved");
		}, 20_000);
	}

	// A start that waits for recovery, whose caller stays, closes its connection, or gives up at its deadline.
	for (const [kind, leaves] of [
		["(control) runs a start that waited for recovery while its caller still waits", "stays"],
		["drops a start whose connection closed while it waited, and counts no client for it", "closes"],
		["drops a start whose caller's deadline passed while it waited, on a connection still open", "times out"],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-recovery-start-");
				const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
				children.push(scope.child);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const held = holdRecovery(scope.child.pid);
				const brokerClosed = brokerSeesClose("late-start");
				const marker = path.join(tempDir.path(), "launched");
				const settled = startContender(scope.projectDir, scope.runtimeDir);
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				const observer = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				try {
					await held.entered;
					// Its deadline is the readiness timeout plus 5 s: 5,010 ms.
					const request = client
						.request(
							{
								op: "start",
								awaitReady: false,
								spec: {
									name: "late-start",
									application: "/bin/sh",
									args: ["-c", 'printf launch > "$1"', "sh", marker],
									cwd: scope.projectDir,
									env: {},
									pty: false,
									restart: "no",
									persist: false,
									detached: false,
									ready: { log: "unused", timeoutMs: 10 },
								},
							},
							undefined,
							NO_START,
						)
						.then(
							result => result.op,
							(error: Error) => error.message,
						);
					// The instrument: the broker holds the start while recovery runs.
					expect(await Promise.race([request, Bun.sleep(200).then(() => "held")])).toBe("held");
					if (leaves === "closes") {
						client.close();
						await brokerClosed;
					}
					if (leaves !== "stays") await request;
					// The caller has given up by now; the broker learns of it only from the deadline it was sent.
					if (leaves === "times out") await Bun.sleep(100);
					held.release();
					const answer = await request;
					const ping = await observer.request({ op: "ping" }, undefined, NO_START);
					// A start that ran writes its marker at once; give it the time a launch takes.
					const deadline = performance.now() + 1_500;
					while (!(await fs.exists(marker)) && performance.now() < deadline) await Bun.sleep(20);

					const dropped = warnings.filter(warning =>
						warning.message.startsWith("Daemon broker dropped a request"),
					);
					expect({
						answer,
						launched: (await fs.exists(marker)) ? await fs.readFile(marker, "utf8") : undefined,
						clients: ping.op === "ping" ? ping.clients : undefined,
						dropped: dropped.map(warning => [warning.message, warning.context?.op]),
					}).toEqual(
						leaves === "stays"
							? { answer: "start", launched: "launch", clients: 2, dropped: [] }
							: {
									answer:
										leaves === "closes" ? "Daemon broker client closed" : "Daemon start request timed out",
									launched: undefined,
									// The observer alone: the dropped request never made its connection a client.
									clients: 1,
									dropped: [
										[
											`Daemon broker dropped a request while it recovered: ${leaves === "closes" ? CLOSED : LATE}`,
											"start",
										],
									],
								},
					);
				} finally {
					held.release();
					client.close();
					observer.close();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			30_000,
		);
	}

	it("answers requests with an error naming the bound once recovery runs past it, then serves", async () => {
		using tempDir = TempDir.createSync("@omp-recovery-bound-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const held = holdRecovery(scope.child.pid);
		const settled = startContender(scope.projectDir, scope.runtimeDir, { recoveryWaitMs: 300 });
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		const ping = (): Promise<string> =>
			client.request({ op: "ping" }, undefined, NO_START).then(
				result => result.op,
				(error: Error) => error.message,
			);
		try {
			await held.entered;
			// One request waits from before the bound, and one is made after it, while recovery still runs.
			const waited = await Promise.race([ping(), Bun.sleep(3_000).then(() => "still waiting")]);
			const later = await Promise.race([ping(), Bun.sleep(3_000).then(() => "still waiting")]);
			held.release();
			let after = await ping();
			for (let tries = 0; after !== "ping" && tries < 60; tries++) {
				await Bun.sleep(50);
				after = await ping();
			}

			expect({
				waited,
				later,
				after,
				warned: warnings.filter(warning => warning.message.startsWith("Daemon broker recovery runs long")),
			}).toEqual({
				waited: "Daemon recovery did not finish in 0.3 s",
				later: "Daemon recovery did not finish in 0.3 s",
				after: "ping",
				warned: [
					{
						message: "Daemon broker recovery runs long: requests are refused until it ends",
						context: { runtimeDir: scope.runtimeDir, waitedMs: 300 },
					},
				],
			});
		} finally {
			held.release();
			client.close();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);

	it("refuses by name one request more than the 64 waiting for recovery, and serves the 64 after it", async () => {
		using tempDir = TempDir.createSync("@omp-recovery-cap-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const held = holdRecovery(scope.child.pid);
		const settled = startContender(scope.projectDir, scope.runtimeDir);
		const answers: { id: string; ok: boolean; error?: string }[] = [];
		let socket: net.Socket | undefined;
		try {
			// The endpoint is bound once recovery runs.
			await held.entered;
			socket = net.createConnection(scope.endpoint);
			let buffer = "";
			socket.on("data", chunk => {
				buffer += chunk.toString();
				for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
					answers.push(JSON.parse(buffer.slice(0, end)));
					buffer = buffer.slice(end + 1);
				}
			});
			socket.write(
				Array.from(
					{ length: 65 },
					(_, index) => `${JSON.stringify({ id: `ping-${index}`, token: TOKEN, operation: { op: "ping" } })}\n`,
				).join(""),
			);
			await Bun.sleep(500);
			const whileRecovering = answers.map(answer => [answer.id, answer.ok, answer.error]);
			held.release();
			const deadline = performance.now() + 5_000;
			while (answers.length < 65 && performance.now() < deadline) await Bun.sleep(20);

			expect({
				whileRecovering,
				answered: answers.length,
				served: answers.filter(answer => answer.ok).length,
			}).toEqual({
				whileRecovering: [
					["ping-64", false, "Daemon broker refused the request: 64 requests already wait for its recovery"],
				],
				answered: 65,
				served: 64,
			});
		} finally {
			held.release();
			socket?.destroy();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);
});
