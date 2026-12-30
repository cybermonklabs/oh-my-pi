// Integration test: real timers are required (ts-no-test-timers exception). A broker of a build without the
// native scope lock is a real Unix-socket listener here, with a real child process and the record a previous
// broker wrote for it. The contender is the real startup path in this process, and its bind is the real native
// bind. Each row asks what the contender changed in a scope another server still serves: nothing may be written,
// and no child may be signalled, until the contender holds the endpoint itself. Since it binds before it recovers
// the records a previous broker left, the last row asks that a request made meanwhile waits for them.
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { FileLock, IpcConnection, IpcServer, Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import type { DaemonSnapshot, DaemonSpec } from "@oh-my-pi/pi-tui/tools/daemon";
import { logger, postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { collectScope } from "../../src/cli/ps-data";
import { type DaemonBrokerStartOptions, startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint, probeBrokerEndpoint } from "../../src/launch/paths";
import {
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_RUNTIME_DIR_ENV,
	type DaemonOperation,
} from "../../src/launch/protocol";

const TOKEN = "legacy-endpoint-token";
const RECORD = "legacy-child";
// The real process reads and signals, taken before any row replaces them.
const realFromPid = Process.fromPid.bind(Process);
const realKill = process.kill.bind(process);

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

/** Run the real startup path on this scope, settling into a value so a rejection is asserted, never unhandled. */
function startContender(
	projectDir: string,
	runtimeDir: string,
	options: DaemonBrokerStartOptions = {},
	idleGraceMs = "60000",
): Promise<unknown> {
	const saved = [DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV, DAEMON_IDLE_GRACE_ENV].map(
		name => [name, process.env[name]] as const,
	);
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = idleGraceMs;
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
 * Whether a real client can still connect to `endpoint`: `true`, or the code of the last error. A reset
 * (ECONNRESET) also reads `true`: only a listener that accepted the connection can reset it, as one that closes
 * each connection it accepts can before the connect completes. A missing socket (ENOENT) fails at once. Any
 * other error is asked again for up to 1 s, since a live listener whose accept queue is full refuses a
 * connection for a moment (Bun's `node:net` reports it as ECONNREFUSED on Linux).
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
		socket.once("error", (error: NodeJS.ErrnoException) =>
			finish(error.code === "ECONNRESET" ? true : (error.code ?? String(error))),
		);
		const outcome = await promise;
		if (outcome === true || outcome === "ENOENT" || performance.now() >= deadline) return outcome;
		await Bun.sleep(50);
	}
}

/** A live child of its own process group, as a previous broker's non-detached daemon running `argv`, with its record. */
async function seedRunningChild(
	runtimeDir: string,
	cwd: string,
	argv = ["sleep", "3600"],
): Promise<Bun.Subprocess<"ignore", "ignore", "ignore">> {
	// Its own OS process group: recovery signals a record's whole group, which must not be this test's.
	const child = Bun.spawn(argv, { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const pin = Process.fromPid(child.pid);
	const mark = pin?.startMark;
	if (typeof mark !== "string") {
		child.kill("SIGKILL");
		throw new Error(`UNKNOWN: the seeded child ${child.pid} could not be pinned`);
	}
	const spec: DaemonSpec = {
		name: RECORD,
		application: argv[0],
		args: argv.slice(1),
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

function recordState(runtimeDir: string, name = RECORD): DaemonSnapshot["state"] {
	const meta = JSON.parse(readFileSync(path.join(runtimeDir, "daemons", name, "meta.json"), "utf8")) as {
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

/** A scope another broker owns: its token, the lease bytes `lease`, and a live child running `argv` with its record. */
async function scopeOf(tempDir: TempDir, lease: string, argv?: string[]): Promise<Scope> {
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	await fs.mkdir(runtimeDir, { mode: 0o700 });
	await fs.writeFile(path.join(runtimeDir, "broker.pid"), lease, { mode: 0o600 });
	await fs.writeFile(path.join(runtimeDir, "broker.token"), TOKEN, { mode: 0o600 });
	// The older build's lock is its own; this scope is held by nothing the native lock can see.
	expect(FileLock.isHeld(path.join(runtimeDir, "broker.pid"))).toBe(false);
	const child = await seedRunningChild(runtimeDir, projectDir, argv);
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
	afterEach(() => {
		mock.restore();
	});

	async function timed(endpoint: string): Promise<{ outcome: true | string; ms: number }> {
		const started = performance.now();
		const outcome = await acceptsConnection(endpoint);
		return { outcome, ms: performance.now() - started };
	}

	it("reads a reset as a live listener, at once", async () => {
		// What a client of a listener that closes each connection it accepts can read before its connect completes.
		spyOn(net, "createConnection").mockImplementation(() => {
			const reset = Object.assign(new EventEmitter(), { destroy: () => undefined });
			setTimeout(() => reset.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })), 0);
			return reset as unknown as net.Socket;
		});
		const { outcome, ms } = await timed("/nonexistent/reset.sock");

		// A retry would take the whole 1 s window.
		expect({ outcome, atOnce: ms < 500 }).toEqual({ outcome: true, atOnce: true });
	});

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
	// The connections the stand-in for an older broker accepted. It keeps each open, as a broker does, until the
	// row ends: one it closed at once could reset a client's connect.
	let standIns: IpcConnection[] = [];
	let children: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];

	afterEach(async () => {
		mock.restore();
		for (const socket of standIns) socket.destroy();
		standIns = [];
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
			legacy = await IpcServer.listen(scope.endpoint, { framing: "lines", maxFrameBytes: 4096 }, socket => {
				standIns.push(socket);
			});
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
				legacy = await serve(scope.endpoint, { framing: "lines", maxFrameBytes: 4096 }, socket => {
					standIns.push(socket);
				});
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

/** A `start` whose daemon writes "launch" to `marker` at once, so a start that ran shows. Its deadline is 5,010 ms. */
function markerStart(name: string, marker: string): Extract<DaemonOperation, { op: "start" }> {
	return {
		op: "start",
		awaitReady: false,
		spec: {
			name,
			application: "/bin/sh",
			args: ["-c", 'printf launch > "$1"', "sh", marker],
			cwd: path.dirname(marker),
			env: {},
			pty: false,
			restart: "no",
			persist: false,
			detached: false,
			ready: { log: "unused", timeoutMs: 10 },
		},
	};
}

/**
 * Holds the frame of the request that starts `name` from the broker's handler, as a stalled event loop reads a
 * frame late; the promise gives the call that hands it over.
 */
function holdFrame(name: string): Promise<() => void> {
	const intercepted = Promise.withResolvers<() => void>();
	const start = IpcConnection.prototype.start;
	spyOn(IpcConnection.prototype, "start").mockImplementation(function (
		this: IpcConnection,
		onLine: (line: string) => void,
		onClose: (reason: string | null) => void,
	) {
		start.call(
			this,
			line => {
				// Only a request carries the token: the client's own end reads answers, never one.
				if (line.includes('"token"') && line.includes(`"${name}"`)) intercepted.resolve(() => onLine(line));
				else onLine(line);
			},
			onClose,
		);
	});
	return intercepted.promise;
}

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

/** The answers the broker writes to `socket`, as they arrive. */
function answersOn(socket: net.Socket): { id: string; ok: boolean; error?: string }[] {
	const answers: { id: string; ok: boolean; error?: string }[] = [];
	let buffer = "";
	socket.on("data", chunk => {
		buffer += chunk.toString();
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			answers.push(JSON.parse(buffer.slice(0, end)));
			buffer = buffer.slice(end + 1);
		}
	});
	return answers;
}

/** A `ping` with its deadline, as a current client sends it, over a connection of its own: its answer. */
async function rawPing(endpoint: string, id: string): Promise<{ id: string; ok: boolean; error?: string }> {
	const socket = net.createConnection(endpoint);
	try {
		const answers = answersOn(socket);
		socket.write(
			`${JSON.stringify({ id, token: TOKEN, timeoutMs: 1_000, deadline: Date.now() + 1_000, operation: { op: "ping" } })}\n`,
		);
		const deadline = performance.now() + 2_000;
		while (answers.length === 0 && performance.now() < deadline) await Bun.sleep(10);
		const [answer] = answers;
		if (answer === undefined) throw new Error(`UNKNOWN: the broker did not answer ${id} in 2 s`);
		return { id: answer.id, ok: answer.ok, error: answer.error };
	} finally {
		socket.destroy();
	}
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
											`Daemon broker dropped a request whose caller no longer waits: ${leaves === "closes" ? CLOSED : LATE}`,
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

	// Recovery's writes are part of it: the first request it serves finds on disk the record it is answered with.
	it("answers a request only once the record recovery reaped is written", async () => {
		using tempDir = TempDir.createSync("@omp-recovery-written-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const metaPath = path.join(scope.runtimeDir, "daemons", RECORD, "meta.json");
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const rename = fs.rename.bind(fs);
		spyOn(fs, "rename").mockImplementation(async (...args: Parameters<typeof fs.rename>) => {
			if (String(args[1]) === metaPath) {
				entered.resolve();
				await released.promise;
			}
			return rename(...args);
		});
		const settled = startContender(scope.projectDir, scope.runtimeDir);
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		try {
			await entered.promise;
			// The record on disk is read as the answer arrives.
			const answer = client.request({ op: "list" }, undefined, NO_START).then(result => ({
				listed: result.op === "list" ? result.daemons.find(daemon => daemon.name === RECORD)?.state : result.op,
				stored: recordState(scope.runtimeDir),
			}));
			// The record's write is held for 1 s, far longer than a served request takes to be answered.
			const whileHeld = await Promise.race([answer.then(() => "answered"), Bun.sleep(1_000).then(() => "waiting")]);
			released.resolve();

			expect({ whileHeld, ...(await answer), runs: runs(scope.child.pid) }).toEqual({
				whileHeld: "waiting",
				listed: "exited",
				stored: "exited",
				runs: false,
			});
		} finally {
			released.resolve();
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

	// The last client leaves while recovery's kill of the previous broker's child waits for a pin.
	for (const [kind, pin] of [
		["(control) idle-exits once recovery has ended the previous broker's child", "pinned"],
		["stays up with no client while signal 0 to a child it cannot pin is refused with EPERM, until it ends", "EPERM"],
		["stays up with no client while signal 0 reaches a child it cannot pin, until it ends", "reached"],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-idle-unpinned-");
				const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
				children.push(scope.child);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const fromPid = Process.fromPid.bind(Process);
				const kill = process.kill.bind(process);
				let pinnable = pin === "pinned";
				spyOn(Process, "fromPid").mockImplementation((pid: number) =>
					!pinnable && pid === scope.child.pid ? null : fromPid(pid),
				);
				spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
					if (!pinnable && pin === "EPERM" && pid === scope.child.pid && signal === 0) {
						throw Object.assign(new Error("kill: EPERM"), { code: "EPERM" });
					}
					return kill(pid, signal);
				});
				const listening = Promise.withResolvers<void>();
				const settled = startContender(
					scope.projectDir,
					scope.runtimeDir,
					{ onListening: listening.resolve },
					"500",
				);
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				const leasePath = path.join(scope.runtimeDir, "broker.pid");
				const exitedWithin = (ms: number): Promise<string> =>
					Promise.race([settled.then(() => "exited"), Bun.sleep(ms).then(() => "stays")]);
				const stayedUp = (): unknown[][] =>
					warnings
						.filter(warning => warning.message.startsWith("Daemon broker stays up"))
						.map(warning => [warning.message, warning.context]);
				try {
					await listening.promise;
					const ping = await client.request({ op: "ping" }, undefined, NO_START);
					// The instrument: this connection is the broker's one client, and closing it leaves none.
					expect(ping.op === "ping" ? ping.clients : undefined).toBe(1);
					client.close();
					// Ten idle graces.
					const idle = {
						broker: await exitedWithin(5_000),
						live: fromPid(scope.child.pid)?.status() === ProcessStatus.Running,
						lease: await fs.exists(leasePath),
						stored: recordState(scope.runtimeDir),
						stayedUp: stayedUp(),
					};
					// Once the child can be pinned, its pending kill runs, and its end lets the broker go.
					pinnable = true;
					const ended = {
						broker: await exitedWithin(8_000),
						live: fromPid(scope.child.pid)?.status() === ProcessStatus.Running,
						lease: await fs.exists(leasePath),
						stored: await storedState(scope.runtimeDir, "exited"),
						stayedUp: stayedUp().length,
					};

					const gone = { broker: "exited", live: false, lease: false, stored: "exited" } as const;
					expect({ idle, ended }).toEqual(
						pin === "pinned"
							? { idle: { ...gone, stayedUp: [] }, ended: { ...gone, stayedUp: 0 } }
							: {
									idle: {
										broker: "stays",
										live: true,
										lease: true,
										stored: "running",
										stayedUp: [
											[
												"Daemon broker stays up with no client: it cannot confirm that these daemons ended",
												{ daemons: [{ name: RECORD, pid: scope.child.pid, state: "running" }] },
											],
										],
									},
									ended: { ...gone, stayedUp: 1 },
								},
					);
				} finally {
					pinnable = true;
					client.close();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			30_000,
		);
	}

	// A start whose frame reaches the broker's handler late (read late, as a stalled event loop reads it)
	// while recovery runs: before its caller's deadline, or after it.
	for (const [kind, late] of [
		["(control) runs a start whose frame reaches its handler late, but before its caller's deadline", false],
		["drops a start whose frame reaches its handler after its caller's deadline, as the handler starts", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-late-frame-");
				const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
				children.push(scope.child);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const held = holdRecovery(scope.child.pid);
				const marker = path.join(tempDir.path(), "launched");
				const frame = holdFrame("late-frame");
				const settled = startContender(scope.projectDir, scope.runtimeDir);
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				const observer = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				try {
					await held.entered;
					const request = client.request(markerStart("late-frame", marker), undefined, NO_START).then(
						result => result.op,
						(error: Error) => error.message,
					);
					const deliver = await frame;
					// Its deadline is the readiness timeout plus 5 s: 5,010 ms. The caller gives up on a connection
					// still open, and the broker's handler gets the frame only then.
					if (late) expect(await request).toBe("Daemon start request timed out");
					deliver();
					await Bun.sleep(100);
					// Recovery still runs, so only a check made as the handler starts can have dropped it by now.
					const droppedWhileHeld = warnings
						.filter(warning => warning.message.startsWith("Daemon broker dropped a request"))
						.map(warning => [warning.message, warning.context?.op]);
					held.release();
					const answer = await request;
					const ping = await observer.request({ op: "ping" }, undefined, NO_START);
					// A start that ran writes its marker at once; give it the time a launch takes.
					const deadline = performance.now() + 1_500;
					while (!(await fs.exists(marker)) && performance.now() < deadline) await Bun.sleep(20);

					expect({
						answer,
						droppedWhileHeld,
						launched: (await fs.exists(marker)) ? await fs.readFile(marker, "utf8") : undefined,
						clients: ping.op === "ping" ? ping.clients : undefined,
					}).toEqual(
						late
							? {
									answer: "Daemon start request timed out",
									droppedWhileHeld: [
										[`Daemon broker dropped a request whose caller no longer waits: ${LATE}`, "start"],
									],
									launched: undefined,
									// The observer alone: the dropped request never made its connection a client.
									clients: 1,
								}
							: { answer: "start", droppedWhileHeld: [], launched: "launch", clients: 2 },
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

	it("drops a start whose frame reaches a serving broker's handler after its caller's deadline", async () => {
		using tempDir = TempDir.createSync("@omp-late-frame-serving-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const marker = path.join(tempDir.path(), "launched");
		const frame = holdFrame("late-serving");
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		const observer = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		try {
			// Serving: recovery has ended, so this start waits for nothing once its handler has it.
			await listening.promise;
			const request = client.request(markerStart("late-serving", marker), undefined, NO_START).then(
				result => result.op,
				(error: Error) => error.message,
			);
			const deliver = await frame;
			const answer = await request;
			deliver();
			const ping = await observer.request({ op: "ping" }, undefined, NO_START);
			const deadline = performance.now() + 1_500;
			while (!(await fs.exists(marker)) && performance.now() < deadline) await Bun.sleep(20);

			expect({
				answer,
				launched: (await fs.exists(marker)) ? await fs.readFile(marker, "utf8") : undefined,
				// The observer alone: the dropped request never made its connection a client.
				clients: ping.op === "ping" ? ping.clients : undefined,
				dropped: warnings
					.filter(warning => warning.message.startsWith("Daemon broker dropped a request"))
					.map(warning => [warning.message, warning.context?.op]),
			}).toEqual({
				answer: "Daemon start request timed out",
				launched: undefined,
				clients: 1,
				dropped: [[`Daemon broker dropped a request whose caller no longer waits: ${LATE}`, "start"]],
			});
		} finally {
			client.close();
			observer.close();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 30_000);

	// A serving broker runs a start that waited for nothing as it is read, whatever its sender did after
	// writing it: only a request that waited for startup is dropped for a closed connection.
	// On macOS too a sender that wrote and closed before the broker's accept reaches the broker: the native
	// accept (crates/pi-natives/src/ipc/unix.rs, peer_uid) reads its uid through LOCAL_PEERCRED, which XNU keeps
	// from the connect. tokio's peer_cred asks LOCAL_PEEREPID first, which XNU refuses with ENOTCONN once the
	// peer is gone.
	for (const [kind, sender] of [
		["(control) runs a start on a serving broker whose sender keeps its connection open", "stays"],
		["runs a start on a serving broker whose sender half-closed its connection after writing it", "half-closes"],
		["runs a start on a serving broker whose sender wrote it and closed its connection", "closes"],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-serving-start-");
				const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
				children.push(scope.child);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const marker = path.join(tempDir.path(), "launched");
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				let socket: net.Socket | undefined;
				try {
					await listening.promise;
					const sending = net.createConnection(scope.endpoint);
					socket = sending;
					sending.on("error", () => undefined);
					const request = `${JSON.stringify({
						id: "serving-start",
						token: TOKEN,
						timeoutMs: 5_010,
						deadline: Date.now() + 5_010,
						operation: markerStart("serving-start", marker),
					})}\n`;
					if (sender === "half-closes") sending.end(request);
					else if (sender === "closes") sending.write(request, () => sending.destroy());
					else sending.write(request);
					const deadline = performance.now() + 3_000;
					while (!(await fs.exists(marker)) && performance.now() < deadline) await Bun.sleep(20);

					// A connection the native accept refused shows here with its reason (macOS: LOCAL_PEERCRED).
					expect({
						launched: (await fs.exists(marker)) ? await fs.readFile(marker, "utf8") : undefined,
						dropped: warnings.filter(
							warning =>
								warning.message.startsWith("Daemon broker dropped a request") ||
								warning.message.startsWith("Daemon broker refused a connection"),
						),
					}).toEqual({ launched: "launch", dropped: [] });
				} finally {
					socket?.destroy();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			20_000,
		);
	}

	// The native accept closes a peer it cannot show runs as this user (its credentials could not be read, or
	// name another uid) before any broker code sees it, and gives the reason: the broker names each in a warning.
	it("names each connection the native accept refuses, with the reason it gives", async () => {
		using tempDir = TempDir.createSync("@omp-refused-peer-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const refusals: ((reason: string) => void)[] = [];
		const listen = IpcServer.listen.bind(IpcServer);
		spyOn(IpcServer, "listen").mockImplementation(async (...args: Parameters<typeof IpcServer.listen>) => {
			if (args[3]) refusals.push(args[3]);
			return listen(...args);
		});
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
		try {
			await listening.promise;
			const reason = "ENOTCONN: read peer credentials: Socket is not connected (os error 57)";
			for (const refused of refusals) refused(reason);

			expect({
				callbacks: refusals.length,
				warned: warnings
					.filter(warning => warning.message.startsWith("Daemon broker refused a connection"))
					.map(warning => [warning.message, warning.context]),
			}).toEqual({
				callbacks: 1,
				warned: [
					[
						"Daemon broker refused a connection: its peer is not shown to run as this user",
						{ endpoint: scope.endpoint, reason },
					],
				],
			});
		} finally {
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);

	it("answers a request with the error naming the bound while broker.pid's write after the bind stalls past it", async () => {
		using tempDir = TempDir.createSync("@omp-lease-write-stall-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const listening = Promise.withResolvers<void>();
		const leasePath = path.join(scope.runtimeDir, "broker.pid");
		const writeFile = fs.writeFile.bind(fs);
		spyOn(fs, "writeFile").mockImplementation(async (...args: Parameters<typeof fs.writeFile>) => {
			if (args[0] === leasePath) {
				entered.resolve();
				await release.promise;
			}
			return writeFile(...args);
		});
		const settled = startContender(scope.projectDir, scope.runtimeDir, {
			recoveryWaitMs: 300,
			onListening: listening.resolve,
		});
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		const ping = (): Promise<string> =>
			client.request({ op: "ping" }, undefined, NO_START).then(
				result => result.op,
				(error: Error) => error.message,
			);
		try {
			// The instrument: broker.pid's write after the bind stalls, and the endpoint already accepts connections.
			expect({
				writing: await Promise.race([entered.promise.then(() => true), Bun.sleep(2_000).then(() => false)]),
				accepts: await acceptsConnection(scope.endpoint),
			}).toEqual({ writing: true, accepts: true });
			const whileStalled = await Promise.race([ping(), Bun.sleep(1_200).then(() => "no answer")]);
			const warned = warnings.filter(warning =>
				warning.message.startsWith("Daemon broker recovery runs long"),
			).length;
			release.resolve();
			await listening.promise;

			expect({ whileStalled, warned, afterWrite: await ping() }).toEqual({
				whileStalled: "Daemon recovery did not finish in 0.3 s",
				warned: 1,
				afterWrite: "ping",
			});
		} finally {
			release.resolve();
			client.close();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);

	// As where the wall clock stepped back after the caller sent its request: the deadline it sent lies ahead,
	// but the duration it waits has passed while the request waited for recovery.
	it("drops a request whose duration passed while it waited, though the wall-clock deadline it sent lies ahead", async () => {
		using tempDir = TempDir.createSync("@omp-recovery-stepped-clock-");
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
			const ahead = Date.now() + 60_000;
			socket.write(
				[
					{ id: "stepped", token: TOKEN, timeoutMs: 200, deadline: ahead, operation: { op: "ping" } },
					// The control: its duration has not passed.
					{ id: "waits", token: TOKEN, timeoutMs: 60_000, deadline: ahead, operation: { op: "ping" } },
				]
					.map(request => `${JSON.stringify(request)}\n`)
					.join(""),
			);
			await Bun.sleep(400);
			held.release();
			const deadline = performance.now() + 5_000;
			while (answers.length < 2 && performance.now() < deadline) await Bun.sleep(20);

			expect(answers.map(answer => [answer.id, answer.ok, answer.error]).sort()).toEqual([
				["stepped", false, "Daemon ping request expired before the broker acted on it"],
				["waits", true, undefined],
			]);
		} finally {
			held.release();
			socket?.destroy();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);

	// A step of the wall clock by a minute, before a start's send or between the send and its handler, which reads
	// the frame at once or once its caller's 300 ms wait has passed. From the handler on, the broker times what is
	// left on its own monotonic clock. A deadline further ahead than the whole wait shows a step back after the
	// send, and is read against the wall clock before that step, so the time the frame waited unread counts, also
	// where a request sent after the step was read first. A request sent after a step back is timed by the new
	// reading. The limit row: a step back (450 ms) smaller than the time the frame waited unread (500 ms) leaves
	// its deadline within its whole wait, as for a request sent after the step, so it runs, up to the size of the
	// step past its caller's deadline.
	for (const [kind, stepMs, steps, late, between, launches] of [
		[
			"(control) runs a start read at once, though the wall clock stepped back after it was sent",
			-60_000,
			"after the send",
			false,
			false,
			true,
		],
		[
			"refuses a start read after its caller's deadline, though the wall clock stepped back before it was read",
			-60_000,
			"after the send",
			true,
			false,
			false,
		],
		[
			"refuses a start read after its caller's deadline across a step back, where a request sent after the step was served first",
			-60_000,
			"after the send",
			true,
			true,
			false,
		],
		[
			"refuses a start read at once, where the wall clock stepped forward past its deadline after it was sent",
			60_000,
			"after the send",
			false,
			false,
			false,
		],
		[
			"(control) runs a start sent once the wall clock had stepped back, read at once",
			-60_000,
			"before the send",
			false,
			false,
			true,
		],
		[
			"(limit) runs a start read past its caller's deadline, where the wall clock stepped back after the send by less than the frame waited unread",
			-450,
			"after the send",
			true,
			false,
			true,
		],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-clock-step-");
				const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
				children.push(scope.child);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const marker = path.join(tempDir.path(), "launched");
				const frame = holdFrame("clock-step");
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				const now = Date.now.bind(Date);
				const step = () => spyOn(Date, "now").mockImplementation(() => now() + stepMs);
				let socket: net.Socket | undefined;
				try {
					await listening.promise;
					// The broker reads the wall clock before the step: as it is made, and as it times this request.
					expect(await rawPing(scope.endpoint, "before")).toEqual({ id: "before", ok: true });
					let clock = steps === "before the send" ? step() : undefined;
					socket = net.createConnection(scope.endpoint);
					const answers = answersOn(socket);
					socket.write(
						`${JSON.stringify({
							id: "clock-step",
							token: TOKEN,
							timeoutMs: 300,
							deadline: Date.now() + 300,
							operation: markerStart("clock-step", marker),
						})}\n`,
					);
					const deliver = await frame;
					if (late) await Bun.sleep(500);
					clock ??= step();
					if (between) expect(await rawPing(scope.endpoint, "after")).toEqual({ id: "after", ok: true });
					deliver();
					const deadline = performance.now() + 1_500;
					while (
						(answers.length === 0 || (launches && !(await fs.exists(marker)))) &&
						performance.now() < deadline
					) {
						await Bun.sleep(20);
					}
					clock.mockRestore();

					expect({
						answer: answers.map(answer => [answer.ok, answer.error]),
						launched: (await fs.exists(marker)) ? await fs.readFile(marker, "utf8") : undefined,
						dropped: warnings
							.filter(warning => warning.message.startsWith("Daemon broker dropped a request"))
							.map(warning => [warning.message, warning.context?.op]),
					}).toEqual(
						launches
							? { answer: [[true, undefined]], launched: "launch", dropped: [] }
							: {
									answer: [[false, "Daemon start request expired before the broker acted on it"]],
									launched: undefined,
									dropped: [
										[
											"Daemon broker dropped a request whose caller no longer waits: its caller's 300 ms deadline passed",
											"start",
										],
									],
								},
					);
				} finally {
					socket?.destroy();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			20_000,
		);
	}

	// A client's wait can be fractional (what is left of a service's ready timeout), and its deadline is
	// `Date.now()` plus that wait: the sum rounds, so it can lie a fraction of a ms further ahead than the wait
	// with no step at all. Read in the millisecond it was sent, after a step back before the send, that is no sign
	// of a step since the send.
	it("runs a start sent after a step back whose fractional wait rounds its deadline past the whole wait", async () => {
		using tempDir = TempDir.createSync("@omp-clock-step-fraction-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const marker = path.join(tempDir.path(), "launched");
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
		let socket: net.Socket | undefined;
		try {
			await listening.promise;
			// The broker reads the wall clock before the step: as it is made, and as it times this request.
			expect(await rawPing(scope.endpoint, "before")).toEqual({ id: "before", ok: true });
			// One reading for the sender and the broker alike: the clock stepped back a minute and stays there.
			const stepped = Date.now() - 60_000;
			const clock = spyOn(Date, "now").mockImplementation(() => stepped);
			// The instrument: a wait whose sum with that reading rounds up past it.
			let timeoutMs: number | undefined;
			for (let micros = 1; micros < 1_000 && timeoutMs === undefined; micros++) {
				const wait = 300 + micros / 1_000;
				const sum = stepped + wait;
				if (sum - stepped > wait) timeoutMs = wait;
			}
			if (timeoutMs === undefined) throw new Error("UNKNOWN: no fractional wait rounds its deadline up");
			socket = net.createConnection(scope.endpoint);
			const answers = answersOn(socket);
			socket.write(
				`${JSON.stringify({
					id: "fraction",
					token: TOKEN,
					timeoutMs,
					deadline: Date.now() + timeoutMs,
					operation: markerStart("fraction", marker),
				})}\n`,
			);
			const deadline = performance.now() + 1_500;
			while ((answers.length === 0 || !(await fs.exists(marker))) && performance.now() < deadline) {
				await Bun.sleep(20);
			}
			clock.mockRestore();

			expect({
				answer: answers.map(answer => [answer.ok, answer.error]),
				launched: (await fs.exists(marker)) ? await fs.readFile(marker, "utf8") : undefined,
				dropped: warnings.filter(warning => warning.message.startsWith("Daemon broker dropped a request")),
			}).toEqual({ answer: [[true, undefined]], launched: "launch", dropped: [] });
		} finally {
			socket?.destroy();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);

	// From its handler on, a request is timed on the monotonic clock: a step of the wall clock while it waits for
	// recovery neither shortens nor lengthens what it was given.
	it("serves a request that waits for recovery while the wall clock steps forward past the deadline it sent", async () => {
		using tempDir = TempDir.createSync("@omp-recovery-forward-step-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const held = holdRecovery(scope.child.pid);
		const settled = startContender(scope.projectDir, scope.runtimeDir);
		let socket: net.Socket | undefined;
		try {
			// The endpoint is bound once recovery runs.
			await held.entered;
			socket = net.createConnection(scope.endpoint);
			const answers = answersOn(socket);
			socket.write(
				`${JSON.stringify({ id: "waits", token: TOKEN, timeoutMs: 5_000, deadline: Date.now() + 5_000, operation: { op: "ping" } })}\n`,
			);
			// Its handler has started by now, and waits for recovery.
			await Bun.sleep(300);
			const now = Date.now.bind(Date);
			const clock = spyOn(Date, "now").mockImplementation(() => now() + 60_000);
			held.release();
			const deadline = performance.now() + 3_000;
			while (answers.length === 0 && performance.now() < deadline) await Bun.sleep(20);
			clock.mockRestore();

			expect(answers.map(answer => [answer.id, answer.ok, answer.error])).toEqual([["waits", true, undefined]]);
		} finally {
			held.release();
			socket?.destroy();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);
});

const OWN = "own-child";
const STAYS_UP = "Daemon broker stays up with no client: it cannot confirm that these daemons ended";
const EXITS_UNCONFIRMED = "Daemon broker exits, but cannot confirm that these daemons ended";

/** A scope no broker serves yet: its token, and no record. */
async function emptyScope(tempDir: TempDir): Promise<{ projectDir: string; runtimeDir: string }> {
	const projectDir = path.join(tempDir.path(), "project");
	const runtimeDir = path.join(tempDir.path(), "runtime");
	await fs.mkdir(projectDir);
	await fs.mkdir(runtimeDir, { mode: 0o700 });
	await fs.writeFile(path.join(runtimeDir, "broker.token"), TOKEN, { mode: 0o600 });
	return { projectDir, runtimeDir };
}

/** Starts `sleep 3600` as the broker's own non-detached daemon {@link OWN}; its pid. */
async function startOwnDaemon(client: DaemonBrokerClient, cwd: string): Promise<number> {
	const started = await client.request(
		{
			op: "start",
			awaitReady: false,
			spec: {
				name: OWN,
				application: "sleep",
				args: ["3600"],
				env: {},
				cwd,
				pty: false,
				restart: "no",
				persist: false,
				detached: false,
			},
		},
		undefined,
		NO_START,
	);
	const pid = started.op === "start" ? started.daemon.pid : undefined;
	if (pid === undefined) throw new Error("UNKNOWN: the daemon did not start");
	return pid;
}

function runs(pid: number): boolean {
	return realFromPid(pid)?.status() === ProcessStatus.Running;
}

/** SIGKILL to `pid`'s process group and to `pid`, through the real kill. */
function hardKill(pid: number): void {
	for (const target of [-pid, pid]) {
		try {
			realKill(target, "SIGKILL");
		} catch {
			// Gone, or no group leader.
		}
	}
}

/**
 * Linux's answer for a daemon of another user, as one started through `sudo`: `pidfd_open` asks no permission, so
 * `Process.fromPid` pins it, and the kernel refuses each signal to it with EPERM. Until `lift`, its pin's terminate
 * gives up after `terminateMs` with the process still running, its killTree signals no process, and a kill of its
 * pid or group throws EPERM. Counts the terminates and killTrees made through its pin.
 */
function refuseSignals(
	pid: number,
	terminateMs = 100,
): { terminates: () => number; killTrees: () => number; lift: () => void } {
	let refused = true;
	let terminates = 0;
	let killTrees = 0;
	spyOn(Process, "fromPid").mockImplementation((asked: number) => {
		const processRef = realFromPid(asked);
		if (!refused || !processRef || asked !== pid) return processRef;
		spyOn(processRef, "terminate").mockImplementation(async () => {
			terminates++;
			await Bun.sleep(terminateMs);
			return processRef.status() !== ProcessStatus.Running;
		});
		spyOn(processRef, "killTree").mockImplementation(() => {
			killTrees++;
			return 0;
		});
		return processRef;
	});
	spyOn(process, "kill").mockImplementation((target: number, signal?: string | number) => {
		if (refused && (target === pid || target === -pid)) {
			throw Object.assign(new Error(`kill ${target}: EPERM`), { code: "EPERM" });
		}
		return realKill(target, signal);
	});
	return {
		terminates: () => terminates,
		killTrees: () => killTrees,
		lift: () => {
			refused = false;
		},
	};
}

/** A daemon the broker cannot pin (no descriptor left: `Process.fromPid` gives null), whose signal 0 is refused. */
function cannotPin(pid: number): void {
	spyOn(Process, "fromPid").mockImplementation((asked: number) => (asked === pid ? null : realFromPid(asked)));
	spyOn(process, "kill").mockImplementation((target: number, signal?: string | number) => {
		if (target === pid && signal === 0) throw Object.assign(new Error("kill: EPERM"), { code: "EPERM" });
		return realKill(target, signal);
	});
}

/** The row `omp ps` shows for `name`: one the broker `brokerPid` names answers for, or, without it, one read offline. */
async function psRow(
	scope: { projectDir: string; runtimeDir: string },
	name: string,
	brokerPid?: number,
): Promise<{ state: string; supervised: boolean; stateUnknown?: string } | undefined> {
	const report = await collectScope({
		kind: "project",
		runtimeDir: scope.runtimeDir,
		projectDir: scope.projectDir,
		brokerPid,
	});
	const row = report.daemons.find(daemon => daemon.snapshot.name === name);
	return row && { state: row.snapshot.state, supervised: row.supervised, stateUnknown: row.stateUnknown };
}

/** The row `omp ps` shows for `name` where no broker answers for the scope. */
function offlineRow(
	scope: { projectDir: string; runtimeDir: string },
	name: string,
): Promise<{ state: string; supervised: boolean; stateUnknown?: string } | undefined> {
	return psRow(scope, name);
}

/** The row `omp ps` shows for `name` while this process's broker answers for the scope. */
function onlineRow(
	scope: { projectDir: string; runtimeDir: string },
	name: string,
): Promise<{ state: string; supervised: boolean; stateUnknown?: string } | undefined> {
	return psRow(scope, name, process.pid);
}

/** The state, and the note of a process group that outlived it, of the record the broker wrote for `name`. */
function recorded(runtimeDir: string, name: string): { state: string; groupRuns?: string } {
	const meta = JSON.parse(readFileSync(path.join(runtimeDir, "daemons", name, "meta.json"), "utf8")) as {
		daemon: DaemonSnapshot;
	};
	return { state: meta.daemon.state, groupRuns: meta.daemon.groupRuns };
}

const GROUP = "group-child";
/** A daemon that forks a member of its process group holding none of its pipes, as `sudo server >/dev/null 2>&1 &`. */
const GROUP_SHELL = ["/bin/sh", "-c", "sleep 3600 </dev/null >/dev/null 2>&1 & wait"];
const GROUP_OUTLIVED = "Daemon broker ended a daemon, but not its process group: a member of it still runs";

/** The note a record keeps, and `omp ps` shows, for a daemon `pid` whose process group outlived it. */
function groupNote(pid: number): string {
	return `process group ${pid} of pid ${pid} did not end: a member of it still runs, which the broker could not end`;
}

/** The first child `pid` forks, once it has, for at most 2 s. */
async function memberOf(pid: number): Promise<number> {
	const deadline = performance.now() + 2_000;
	for (;;) {
		const member = realFromPid(pid)?.children()[0]?.pid;
		if (member !== undefined) return member;
		if (performance.now() >= deadline) throw new Error(`UNKNOWN: daemon ${pid} forked no member in 2 s`);
		await Bun.sleep(10);
	}
}

/** Starts {@link GROUP_SHELL} as the broker's own non-detached daemon {@link GROUP}: its pid, and its member's. */
async function startGroupDaemon(client: DaemonBrokerClient, cwd: string): Promise<{ leader: number; member: number }> {
	const started = await client.request(
		{
			op: "start",
			awaitReady: false,
			spec: {
				name: GROUP,
				application: GROUP_SHELL[0],
				args: GROUP_SHELL.slice(1),
				env: {},
				cwd,
				pty: false,
				restart: "no",
				persist: false,
				detached: false,
			},
		},
		undefined,
		NO_START,
	);
	const leader = started.op === "start" ? started.daemon.pid : undefined;
	if (leader === undefined) throw new Error("UNKNOWN: the daemon did not start");
	return { leader, member: await memberOf(leader) };
}

/**
 * A member of `leader`'s process group the kernel refuses this broker's signals for, as one started through `sudo`:
 * the terminate through the leader's pin ends the leader alone, with a real SIGTERM to its pid, and gives false, as
 * the native one does while a member of the group runs on. Counts the terminates made through the pin.
 */
function refuseGroupMember(leader: number): { terminates: () => number } {
	let terminates = 0;
	spyOn(Process, "fromPid").mockImplementation((asked: number) => {
		const processRef = realFromPid(asked);
		if (!processRef || asked !== leader) return processRef;
		spyOn(processRef, "terminate").mockImplementation(async () => {
			terminates++;
			realKill(leader, "SIGTERM");
			const deadline = performance.now() + 2_000;
			while (processRef.status() === ProcessStatus.Running && performance.now() < deadline) await Bun.sleep(10);
			return false;
		});
		return processRef;
	});
	return { terminates: () => terminates };
}

/** The warnings among `warnings` that open with one of `prefixes`, as `[message, context]`. */
function warningsOpening(
	warnings: { message: string; context?: Record<string, unknown> }[],
	...prefixes: string[]
): unknown[][] {
	return warnings
		.filter(warning => prefixes.some(prefix => warning.message.startsWith(prefix)))
		.map(warning => [warning.message, warning.context]);
}

// A kill the broker made that did not end its daemon is never taken for its end: the daemon is kept, supervised and
// named, its record not terminal, and `omp ps` reads its process once no broker answers.
describe.skipIf(process.platform === "win32")("a daemon broker whose kill of a daemon did not end it", () => {
	const previousTitle = process.title;
	let children: Bun.Subprocess<"ignore", "ignore", "ignore">[] = [];
	let pids: number[] = [];

	afterEach(async () => {
		mock.restore();
		for (const pid of pids) hardKill(pid);
		pids = [];
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await child.exited;
		}
		children = [];
		process.title = previousTitle;
	});

	for (const [kind, refused] of [
		["(control) recovery ends a previous broker's child it can signal, and reaps its record", false],
		["recovery keeps supervising a previous broker's child it pins whose signals the kernel refuses", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-refused-recovery-");
				const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
				children.push(scope.child);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const refusal = refused ? refuseSignals(scope.child.pid) : undefined;
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				try {
					await listening.promise;
					const listed = await client.request({ op: "list" }, undefined, NO_START);
					const row = listed.op === "list" ? listed.daemons.find(daemon => daemon.name === RECORD) : undefined;
					// The instrument: recovery took the pinned path, and terminated the child through its pin.
					if (refusal) expect(refusal.terminates()).toBe(1);

					expect({
						listed: row?.state,
						stored: recordState(scope.runtimeDir),
						runs: runs(scope.child.pid),
						warned: warningsOpening(warnings, "Daemon broker could not end"),
					}).toEqual(
						refused
							? {
									listed: "running",
									stored: "running",
									runs: true,
									warned: [
										[
											"Daemon broker could not end a recovered daemon, which runs: it keeps supervising it",
											{
												name: RECORD,
												pid: scope.child.pid,
												processGroup: scope.child.pid,
												refusal: "EPERM",
											},
										],
									],
								}
							: { listed: "exited", stored: "exited", runs: false, warned: [] },
					);
				} finally {
					client.close();
					refusal?.lift();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			20_000,
		);
	}

	it("answers list at once while a kill the kernel refuses is pending, and makes no terminate it would refuse", async () => {
		using tempDir = TempDir.createSync("@omp-refused-list-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		captureWarnings();
		// Each terminate through the pin gives up after 2 s, as the native one waits out its grace.
		const refusal = refuseSignals(scope.child.pid, 2_000);
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		try {
			await listening.promise;
			const took: number[] = [];
			for (let lists = 0; lists < 5; lists++) {
				const started = performance.now();
				await client.request({ op: "list" }, undefined, NO_START);
				took.push(performance.now() - started);
				await Bun.sleep(100);
			}

			// Recovery's terminate alone: the pending kill, retried at each refresh, makes none.
			expect({ terminates: refusal.terminates(), slowestUnder300Ms: Math.max(...took) < 300 }).toEqual({
				terminates: 1,
				slowestUnder300Ms: true,
			});
		} finally {
			client.close();
			refusal.lift();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);

	it("stays up with no client while a kill the kernel refused is pending, until the child ends", async () => {
		using tempDir = TempDir.createSync("@omp-refused-idle-hold-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }));
		children.push(scope.child);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const refusal = refuseSignals(scope.child.pid);
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve }, "500");
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		const exitedWithin = (ms: number): Promise<string> =>
			Promise.race([settled.then(() => "exited"), Bun.sleep(ms).then(() => "stays")]);
		try {
			await listening.promise;
			const ping = await client.request({ op: "ping" }, undefined, NO_START);
			// The instrument: this connection is the broker's one client, and closing it leaves none.
			expect(ping.op === "ping" ? ping.clients : undefined).toBe(1);
			client.close();
			// Six idle graces.
			const idle = {
				broker: await exitedWithin(3_000),
				runs: runs(scope.child.pid),
				stored: recordState(scope.runtimeDir),
				stayedUp: warningsOpening(warnings, STAYS_UP),
			};
			// Once the kernel lets this broker signal the child, its pending kill ends it, and its end lets the broker go.
			refusal.lift();
			const ended = {
				broker: await exitedWithin(8_000),
				runs: runs(scope.child.pid),
				stored: await storedState(scope.runtimeDir, "exited"),
			};

			expect({ idle, ended }).toEqual({
				idle: {
					broker: "stays",
					runs: true,
					stored: "running",
					stayedUp: [[STAYS_UP, { daemons: [{ name: RECORD, pid: scope.child.pid, state: "running" }] }]],
				},
				ended: { broker: "exited", runs: false, stored: "exited" },
			});
		} finally {
			refusal.lift();
			client.close();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 30_000);

	it("stays up with no client while its own daemon cannot be pinned, until that daemon ends", async () => {
		using tempDir = TempDir.createSync("@omp-unpinned-idle-hold-");
		const scope = await emptyScope(tempDir);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve }, "500");
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		const exitedWithin = (ms: number): Promise<string> =>
			Promise.race([settled.then(() => "exited"), Bun.sleep(ms).then(() => "stays")]);
		try {
			await listening.promise;
			const pid = await startOwnDaemon(client, scope.projectDir);
			pids.push(pid);
			cannotPin(pid);
			client.close();
			const idle = {
				broker: await exitedWithin(3_000),
				runs: runs(pid),
				stored: recordState(scope.runtimeDir, OWN),
				stayedUp: warningsOpening(warnings, STAYS_UP),
			};
			// The daemon ends of a signal from outside: a failure, which settles its record and lets the broker go.
			hardKill(pid);
			const ended = { broker: await exitedWithin(5_000), stored: recordState(scope.runtimeDir, OWN) };

			expect({ idle, ended }).toEqual({
				idle: {
					broker: "stays",
					runs: true,
					stored: "running",
					stayedUp: [[STAYS_UP, { daemons: [{ name: OWN, pid, state: "running" }] }]],
				},
				ended: { broker: "exited", stored: "failed" },
			});
		} finally {
			client.close();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 30_000);

	for (const [kind, refused] of [
		["(control) idle-exits once it has stopped its own daemon", false],
		["idle-exits naming its own daemon whose stop the kernel refused, recorded stopping and read so offline", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-refused-idle-exit-");
				const scope = await emptyScope(tempDir);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const listening = Promise.withResolvers<void>();
				const settled = startContender(
					scope.projectDir,
					scope.runtimeDir,
					{ onListening: listening.resolve },
					"500",
				);
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				try {
					await listening.promise;
					const pid = await startOwnDaemon(client, scope.projectDir);
					pids.push(pid);
					const refusal = refused ? refuseSignals(pid) : undefined;
					client.close();
					const broker = await Promise.race([settled.then(() => "exited"), Bun.sleep(10_000).then(() => "stays")]);
					// The instrument: the stop took the pinned path, and terminated the daemon through its pin.
					if (refusal) expect(refusal.terminates()).toBeGreaterThan(0);

					expect({
						broker,
						runs: runs(pid),
						stored: recordState(scope.runtimeDir, OWN),
						warned: warningsOpening(warnings, "Daemon broker could not end", EXITS_UNCONFIRMED),
						offline: await offlineRow(scope, OWN),
					}).toEqual(
						refused
							? {
									broker: "exited",
									runs: true,
									stored: "stopping",
									warned: [
										[
											"Daemon broker could not end a daemon it stopped, which runs: its kill stays pending",
											{ name: OWN, pid, processGroup: pid, refusal: "EPERM" },
										],
										[EXITS_UNCONFIRMED, { daemons: [{ name: OWN, pid, state: "stopping" }] }],
									],
									offline: {
										state: "stopping",
										supervised: false,
										stateUnknown: `its broker is not running; pid ${pid} cannot be signalled (EPERM)`,
									},
								}
							: {
									broker: "exited",
									runs: false,
									stored: "exited",
									warned: [],
									offline: { state: "exited", supervised: false, stateUnknown: undefined },
								},
					);
				} finally {
					client.close();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			30_000,
		);
	}

	for (const [kind, unpinnable] of [
		["(control) a SIGTERM shutdown stops its own daemon, which reads exited offline", false],
		["a SIGTERM shutdown names its own daemon it cannot pin, recorded stopping and read so offline", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-unconfirmed-shutdown-");
				const scope = await emptyScope(tempDir);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				try {
					await listening.promise;
					const pid = await startOwnDaemon(client, scope.projectDir);
					pids.push(pid);
					if (unpinnable) cannotPin(pid);
					client.close();
					await shutdown();

					expect({
						result: await settled,
						runs: runs(pid),
						stored: recordState(scope.runtimeDir, OWN),
						warned: warningsOpening(warnings, EXITS_UNCONFIRMED),
						offline: await offlineRow(scope, OWN),
					}).toEqual(
						unpinnable
							? {
									result: "resolved",
									runs: true,
									stored: "stopping",
									warned: [[EXITS_UNCONFIRMED, { daemons: [{ name: OWN, pid, state: "stopping" }] }]],
									offline: {
										state: "stopping",
										supervised: false,
										stateUnknown: `its broker is not running; pid ${pid} cannot be signalled (EPERM)`,
									},
								}
							: {
									result: "resolved",
									runs: false,
									stored: "exited",
									warned: [],
									offline: { state: "exited", supervised: false, stateUnknown: undefined },
								},
					);
				} finally {
					client.close();
				}
			},
			20_000,
		);
	}

	for (const [kind, refused] of [
		["(control) sends a signal to its own daemon it can signal", false],
		["answers a send whose signal the kernel refused with the refusal, never as sent", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-refused-send-");
				const scope = await emptyScope(tempDir);
				const shutdown = captureBrokerShutdown();
				captureWarnings();
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				let refusal: ReturnType<typeof refuseSignals> | undefined;
				try {
					await listening.promise;
					const pid = await startOwnDaemon(client, scope.projectDir);
					pids.push(pid);
					refusal = refused ? refuseSignals(pid) : undefined;
					const sent = await client
						.request({ op: "send", name: OWN, signal: "SIGTERM" }, undefined, NO_START)
						.then(
							result => result.op,
							(error: Error) => error.message,
						);
					const deadline = performance.now() + 2_000;
					while (runs(pid) && performance.now() < deadline) await Bun.sleep(20);
					// The instrument: the send took the pinned path, and signalled the daemon's tree through its pin.
					if (refusal) expect(refusal.killTrees()).toBe(1);

					expect({ sent, runs: runs(pid) }).toEqual(
						refused
							? { sent: `Daemon ${OWN} did not receive SIGTERM: the kernel refused it (EPERM)`, runs: true }
							: { sent: "send", runs: false },
					);
				} finally {
					client.close();
					refusal?.lift();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			20_000,
		);
	}

	for (const [kind, refused] of [
		["(control) restarts its own daemon once its stop has ended it", false],
		["refuses to restart its own daemon whose stop the kernel refused, and launches no second one", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-refused-restart-");
				const scope = await emptyScope(tempDir);
				const shutdown = captureBrokerShutdown();
				captureWarnings();
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				let refusal: ReturnType<typeof refuseSignals> | undefined;
				try {
					await listening.promise;
					const pid = await startOwnDaemon(client, scope.projectDir);
					pids.push(pid);
					refusal = refused ? refuseSignals(pid) : undefined;
					const restarted = await client.request({ op: "restart", name: OWN }, undefined, NO_START).then(
						result => (result.op === "restart" ? result.daemon.pid : undefined),
						(error: Error) => error.message,
					);
					if (typeof restarted === "number") pids.push(restarted);
					const listed = await client.request({ op: "list" }, undefined, NO_START);
					const row = listed.op === "list" ? listed.daemons.find(daemon => daemon.name === OWN) : undefined;

					expect({
						restarted:
							typeof restarted === "number" ? (restarted === pid ? "the same pid" : "a new pid") : restarted,
						listed: row?.state,
						listedPid: row?.pid === pid ? "the first" : "another",
						firstRuns: runs(pid),
					}).toEqual(
						refused
							? {
									restarted: `Daemon ${OWN} did not stop`,
									listed: "stopping",
									listedPid: "the first",
									firstRuns: true,
								}
							: { restarted: "a new pid", listed: "running", listedPid: "another", firstRuns: false },
					);
				} finally {
					client.close();
					refusal?.lift();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			20_000,
		);
	}

	for (const [kind, refused] of [
		["(control) a stop ends its own daemon and the member of its process group, and reads a plain end", false],
		["names a stop whose kill a member of its daemon's process group outlived, and never reads a plain end", true],
	] as const) {
		it(
			kind,
			async () => {
				using tempDir = TempDir.createSync("@omp-refused-group-stop-");
				const scope = await emptyScope(tempDir);
				const shutdown = captureBrokerShutdown();
				const warnings = captureWarnings();
				const listening = Promise.withResolvers<void>();
				const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
				const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
				try {
					await listening.promise;
					const { leader, member } = await startGroupDaemon(client, scope.projectDir);
					pids.push(leader, member);
					const refusal = refused ? refuseGroupMember(leader) : undefined;
					const stopped = await client.request({ op: "stop", name: GROUP, timeoutMs: 500 }, undefined, NO_START);
					const listed = await client.request({ op: "list" }, undefined, NO_START);
					const row = listed.op === "list" ? listed.daemons.find(daemon => daemon.name === GROUP) : undefined;
					const online = await onlineRow(scope, GROUP);
					// The instrument: the stop took the pinned path, and terminated the daemon through its pin.
					if (refusal) expect(refusal.terminates()).toBe(1);
					client.close();
					await shutdown();
					const note = refused ? groupNote(leader) : undefined;

					expect({
						stopped:
							stopped.op === "stop"
								? { state: stopped.daemon.state, groupRuns: stopped.daemon.groupRuns }
								: stopped.op,
						listed: { state: row?.state, groupRuns: row?.groupRuns },
						stored: recorded(scope.runtimeDir, GROUP),
						leaderRuns: runs(leader),
						memberRuns: runs(member),
						warned: warningsOpening(warnings, GROUP_OUTLIVED),
						online,
						offline: await offlineRow(scope, GROUP),
					}).toEqual({
						stopped: { state: "exited", groupRuns: note },
						listed: { state: "exited", groupRuns: note },
						stored: { state: "exited", groupRuns: note },
						leaderRuns: false,
						memberRuns: refused,
						warned: refused ? [[GROUP_OUTLIVED, { name: GROUP, pid: leader, processGroup: leader }]] : [],
						online: { state: "exited", supervised: true, stateUnknown: note },
						offline: { state: "exited", supervised: false, stateUnknown: note },
					});
				} finally {
					client.close();
					await shutdown();
				}
				expect(await settled).toBe("resolved");
			},
			20_000,
		);
	}

	it("names recovery's kill of a previous broker's child whose process group outlived it, never a plain end", async () => {
		using tempDir = TempDir.createSync("@omp-refused-group-recovery-");
		const scope = await scopeOf(tempDir, JSON.stringify({ pid: process.pid }), GROUP_SHELL);
		children.push(scope.child);
		const member = await memberOf(scope.child.pid);
		pids.push(member);
		const shutdown = captureBrokerShutdown();
		const warnings = captureWarnings();
		const refusal = refuseGroupMember(scope.child.pid);
		const listening = Promise.withResolvers<void>();
		const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
		const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
		try {
			await listening.promise;
			const listed = await client.request({ op: "list" }, undefined, NO_START);
			const row = listed.op === "list" ? listed.daemons.find(daemon => daemon.name === RECORD) : undefined;
			// The instrument: recovery took the pinned path, and terminated the child through its pin.
			expect(refusal.terminates()).toBe(1);

			expect({
				listed: { state: row?.state, groupRuns: row?.groupRuns },
				stored: recorded(scope.runtimeDir, RECORD),
				leaderRuns: runs(scope.child.pid),
				memberRuns: runs(member),
				warned: warningsOpening(warnings, GROUP_OUTLIVED, "Daemon broker could not end"),
			}).toEqual({
				listed: { state: "exited", groupRuns: groupNote(scope.child.pid) },
				stored: { state: "exited", groupRuns: groupNote(scope.child.pid) },
				leaderRuns: false,
				memberRuns: true,
				warned: [[GROUP_OUTLIVED, { name: RECORD, pid: scope.child.pid, processGroup: scope.child.pid }]],
			});
		} finally {
			client.close();
			await shutdown();
		}
		expect(await settled).toBe("resolved");
	}, 20_000);
});

const LAUNCHED = "launched-child";
const LATE_LAUNCH = "Daemon broker launched a daemon after";
const SHUTTING_DOWN = `Daemon broker is shutting down: ${LAUNCHED} was not launched`;

/**
 * A `start` of `name` in `cwd` whose daemon writes its pid to `marker` and runs on, so that a launch shows and names
 * its process. Its deadline is 5,010 ms.
 */
function pidMarkerStart(
	name: string,
	marker: string,
	cwd: string,
	replace = false,
): Extract<DaemonOperation, { op: "start" }> {
	return {
		op: "start",
		replace,
		awaitReady: false,
		spec: {
			name,
			application: "/bin/sh",
			args: ["-c", 'printf %s "$$" > "$1"; exec sleep 3600', "sh", marker],
			cwd,
			env: {},
			pty: false,
			restart: "no",
			persist: false,
			detached: false,
			ready: { log: "unused", timeoutMs: 10 },
		},
	};
}

/** The pid a {@link pidMarkerStart} daemon wrote to `marker`, once it has, for at most `ms`; `undefined` if none did. */
async function markerPid(marker: string, ms: number): Promise<number | undefined> {
	const deadline = performance.now() + ms;
	for (;;) {
		const text = await fs.readFile(marker, "utf8").catch(() => "");
		if (text !== "") return Number(text);
		if (performance.now() >= deadline) return undefined;
		await Bun.sleep(20);
	}
}

/** The cwd check of a start in `cwd` waits for `release`: that start is held up before its launch. */
function holdStat(cwd: string): { entered: Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const stat = fs.stat.bind(fs);
	spyOn(fs, "stat").mockImplementation((async (target: string, ...rest: unknown[]) => {
		if (String(target) === cwd) {
			entered.resolve();
			await released.promise;
		}
		return (stat as (...args: unknown[]) => Promise<Stats>)(target, ...rest);
	}) as typeof fs.stat);
	return { entered: entered.promise, release: () => released.resolve() };
}

// A daemon launched where no caller learns of it is named: one launched after its caller's deadline passed is kept,
// listed and named in a warning, and a launch reached as the broker shuts down is refused, by name, to its caller.
describe.skipIf(process.platform === "win32")(
	"a daemon broker launching for a caller that left, or as it shuts down",
	() => {
		let pids: number[] = [];

		afterEach(() => {
			mock.restore();
			for (const pid of pids) hardKill(pid);
			pids = [];
		});

		for (const [kind, late] of [
			["(control) launches a start held up before its launch while its caller waits, and names nothing", false],
			["names a daemon it launched after its caller's deadline passed, which it keeps and lists", true],
		] as const) {
			it(
				kind,
				async () => {
					using tempDir = TempDir.createSync("@omp-late-launch-");
					const scope = await emptyScope(tempDir);
					const shutdown = captureBrokerShutdown();
					const warnings = captureWarnings();
					const listening = Promise.withResolvers<void>();
					const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
					const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
					try {
						await listening.promise;
						const cwd = path.join(tempDir.path(), "held");
						await fs.mkdir(cwd);
						const marker = path.join(cwd, "pid");
						const held = holdStat(cwd);
						const answer = client.request(pidMarkerStart(LAUNCHED, marker, cwd), undefined, NO_START).then(
							result => (result.op === "start" ? `started ${result.daemon.pid}` : result.op),
							(error: Error) => error.message,
						);
						await held.entered;
						// Late: the cwd check is held until the caller's 5,010 ms wait has ended, and 50 ms more, past the
						// broker's own reading of that deadline. In time: it is released at once.
						const timedOut = late ? await answer : undefined;
						if (late) await Bun.sleep(50);
						held.release();
						const pid = await markerPid(marker, 2_000);
						if (pid !== undefined) pids.push(pid);
						const listed = await client.request({ op: "list" }, undefined, NO_START);
						const row =
							listed.op === "list" ? listed.daemons.find(daemon => daemon.name === LAUNCHED) : undefined;

						expect({
							answer: late ? timedOut : await answer,
							listed: { state: row?.state, pid: row?.pid },
							online: (await onlineRow(scope, LAUNCHED))?.state,
							runs: pid !== undefined && runs(pid),
							warned: warningsOpening(warnings, LATE_LAUNCH),
						}).toEqual({
							answer: late ? "Daemon start request timed out" : `started ${pid}`,
							listed: { state: "starting", pid },
							online: "starting",
							runs: true,
							warned: late
								? [
										[
											`${LATE_LAUNCH} its caller's 5010 ms deadline passed: its caller no longer waits, and it runs`,
											{ name: LAUNCHED, pid, timeoutMs: 5_010 },
										],
									]
								: [],
						});
					} finally {
						client.close();
						await shutdown();
					}
					expect(await settled).toBe("resolved");
				},
				20_000,
			);
		}

		for (const [kind, inFlight] of [
			["(control) stops at its shutdown the daemon a replace launched before it", false],
			["refuses, by name, the launch of a replace in flight as it shuts down, and launches nothing", true],
		] as const) {
			it(
				kind,
				async () => {
					using tempDir = TempDir.createSync("@omp-shutdown-launch-");
					const scope = await emptyScope(tempDir);
					const shutdown = captureBrokerShutdown();
					const warnings = captureWarnings();
					const listening = Promise.withResolvers<void>();
					const settled = startContender(scope.projectDir, scope.runtimeDir, { onListening: listening.resolve });
					const client = await createDaemonBrokerClient(scope.projectDir, { runtimeDir: scope.runtimeDir });
					try {
						await listening.promise;
						// It ignores SIGTERM, which its exec keeps: a stop of it waits out the whole 2 s grace for its kill.
						// It writes its pid once the trap is set; a SIGTERM before that would end it at once.
						const firstMarker = path.join(tempDir.path(), "first-pid");
						const first = await client.request(
							{
								op: "start",
								awaitReady: false,
								spec: {
									name: LAUNCHED,
									application: "/bin/sh",
									args: ["-c", 'trap "" TERM; printf %s "$$" > "$1"; exec sleep 3600', "sh", firstMarker],
									env: {},
									cwd: scope.projectDir,
									pty: false,
									restart: "no",
									persist: false,
									detached: false,
								},
							},
							undefined,
							NO_START,
						);
						const firstPid = first.op === "start" ? first.daemon.pid : undefined;
						if (firstPid === undefined) throw new Error("UNKNOWN: the first daemon did not start");
						pids.push(firstPid);
						if ((await markerPid(firstMarker, 2_000)) !== firstPid) {
							throw new Error("UNKNOWN: the first daemon did not set its SIGTERM trap");
						}
						const marker = path.join(tempDir.path(), "replacement-pid");
						const replaced = client
							.request(pidMarkerStart(LAUNCHED, marker, scope.projectDir, true), undefined, NO_START)
							.then(
								result => (result.op === "start" ? `started ${result.daemon.pid}` : result.op),
								(error: Error) => error.message,
							);
						// In flight: 400 ms into the replace's stop of the first daemon. The control: once it is answered.
						const answered = inFlight ? undefined : await replaced;
						if (inFlight) await Bun.sleep(400);
						await shutdown();
						const result = await settled;
						// A launch after the shutdown would write the marker within this.
						const pid = await markerPid(marker, 500);
						if (pid !== undefined) pids.push(pid);

						expect({
							answer: inFlight ? await replaced : answered,
							result,
							launched: pid === undefined ? "nothing" : runs(pid) ? "a daemon that runs" : "a daemon that ended",
							firstRuns: runs(firstPid),
							stored: recordState(scope.runtimeDir, LAUNCHED),
							warned: warningsOpening(warnings, SHUTTING_DOWN, EXITS_UNCONFIRMED),
						}).toEqual(
							inFlight
								? {
										answer: SHUTTING_DOWN,
										result: "resolved",
										launched: "nothing",
										firstRuns: false,
										stored: "exited",
										warned: [[SHUTTING_DOWN, { name: LAUNCHED }]],
									}
								: {
										answer: `started ${pid}`,
										result: "resolved",
										launched: "a daemon that ended",
										firstRuns: false,
										stored: "exited",
										warned: [],
									},
						);
					} finally {
						client.close();
						await shutdown();
					}
				},
				20_000,
			);
		}
	},
);
