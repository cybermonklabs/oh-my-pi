// Integration test — real timers are required (ts-no-test-timers exception): the client dials a real
// broker over its unix socket, and the races it guards are between real broker timers (the idle
// shutdown, the first-request window) and real socket events, which fake timers cannot order. Where
// a test needs a process stalled past a broker window, it blocks this process's event loop, which the
// in-process broker shares, so the stall is exact rather than a guessed sleep.
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, IpcServer, Process } from "@oh-my-pi/pi-natives";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { type DaemonBrokerStartOptions, startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { createDaemonBrokerClient, type DaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint } from "../../src/launch/paths";
import * as presence from "../../src/launch/presence";
import { readLiveDaemonBrokerPid } from "../../src/launch/presence";
import { DAEMON_IDLE_GRACE_ENV, DAEMON_PROJECT_DIR_ENV, DAEMON_RUNTIME_DIR_ENV } from "../../src/launch/protocol";
import { expectOwnBroker } from "./helpers";

const IDLE_GRACE_MS = 100;
const FIRST_REQUEST_WINDOW_MS = 300;
/** Longer than any single wait of a client that drops an unanswered connection after 1 s, 2 s, 4 s. */
const SLOW_FIRST_ANSWER_MS = 4_500;
/** Reconnects to observe: enough for the delays to double up to their 2 s cap and stay there. */
const RECONNECTS_OBSERVED = 8;

/** One turn of the event loop: lets every callback already due run. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Run `action` after `depth` microtask turns from now. */
function atMicrotaskDepth(depth: number, action: () => void): void {
	let tick = Promise.resolve();
	for (let index = 0; index < depth; index++) tick = tick.then();
	void tick.then(action);
}

/** Answer a client's request line with a ping result, as a broker does. */
function answerPing(connection: IpcConnection, line: string, projectDir: string): void {
	const request: unknown = JSON.parse(line);
	const id = isRecord(request) && typeof request.id === "string" ? request.id : "unknown";
	connection.send(JSON.stringify({ id, ok: true, result: { op: "ping", projectDir } }));
}

function failureMessage(failure: unknown): string {
	return failure instanceof Error ? failure.message : String(failure);
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function startBroker(projectDir: string, runtimeDir: string, options: DaemonBrokerStartOptions = {}): Promise<void> {
	const previousProjectDir = process.env[DAEMON_PROJECT_DIR_ENV];
	const previousRuntimeDir = process.env[DAEMON_RUNTIME_DIR_ENV];
	const previousGrace = process.env[DAEMON_IDLE_GRACE_ENV];
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = String(IDLE_GRACE_MS);
	const broker = startDaemonBrokerFromEnvironment(options);
	restoreEnv(DAEMON_PROJECT_DIR_ENV, previousProjectDir);
	restoreEnv(DAEMON_RUNTIME_DIR_ENV, previousRuntimeDir);
	restoreEnv(DAEMON_IDLE_GRACE_ENV, previousGrace);
	return broker;
}

/** Block this process (the client and the in-process broker alike) for `ms`. */
function stall(ms: number): void {
	const until = performance.now() + ms;
	while (performance.now() < until) {
		// A busy wait: no timer, socket event or promise of this process runs meanwhile.
	}
}

/**
 * What a mocked broker start returns: a broker process that has already exited with code 0, as one
 * that lost the scope lease does. The client waits for no broker of its own, and starts the next
 * one on its usual schedule.
 */
function exitedBroker(): Bun.Subprocess {
	return {
		pid: 0,
		exited: Promise.resolve(0),
		exitCode: 0,
		signalCode: null,
		unref() {},
		kill() {},
	} as unknown as Bun.Subprocess;
}

/** What a mocked broker start returns for a broker that never exits while the test runs. */
function liveBroker(): Bun.Subprocess {
	return {
		pid: 0,
		exited: new Promise<number>(() => {}),
		exitCode: null,
		signalCode: null,
		unref() {},
		kill() {},
	} as unknown as Bun.Subprocess;
}

/** A mocked broker start whose process lives until the test makes it exit with `code`. */
function crashableBroker(): { child: Bun.Subprocess; exit(code: number): void } {
	const exited = Promise.withResolvers<number>();
	const child = {
		pid: 0,
		exited: exited.promise,
		exitCode: null as number | null,
		signalCode: null,
		unref() {},
		kill() {},
	};
	return {
		child: child as unknown as Bun.Subprocess,
		exit(code) {
			child.exitCode = code;
			exited.resolve(code);
		},
	};
}

describe("daemon broker client dialling", () => {
	const restores: (() => void)[] = [];
	afterEach(() => {
		for (const restore of restores.splice(0)) restore();
	});

	// A caller that gives up while the client connects leaves the connection cached for the next
	// caller. That connection must already be one the broker serves, or the broker's first-request
	// window can close it under the next caller's request.
	it("serves the next request on a connection whose first caller gave up while it connected", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-cancel-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, {
			onListening: () => listening.resolve(),
			firstRequestTimeoutMs: FIRST_REQUEST_WINDOW_MS,
		});
		try {
			await listening.promise;
			const controller = new AbortController();
			const cancelled = client.request({ op: "ping" }, controller.signal);
			controller.abort();
			await expect(cancelled).rejects.toThrow("Daemon broker request aborted");
			stall(FIRST_REQUEST_WINDOW_MS + 200);
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			await expectOwnBroker(runtimeDir);
			client.close();
			await broker;
		} finally {
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A broker that reads a connection only after its first-request window has passed (a stall
	// between accepting and reading) closes that connection with the client's first request unread.
	// The client dials again instead of failing the request.
	it("serves a first request the broker read only after its first-request window closed the connection", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-late-read-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listen = IpcServer.listen.bind(IpcServer);
		let delayed = false;
		// The broker reads the first connection's lines only after its window has closed it.
		const spy = spyOn(IpcServer, "listen").mockImplementation((endpoint, options, accept) =>
			listen(endpoint, options, connection => {
				if (!delayed) {
					delayed = true;
					const start = connection.start.bind(connection);
					connection.start = (onLine, onClose) =>
						start(line => {
							setTimeout(() => onLine(line), FIRST_REQUEST_WINDOW_MS + 200);
						}, onClose);
				}
				accept(connection);
			}),
		);
		restores.push(() => spy.mockRestore());
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, {
			onListening: () => listening.resolve(),
			firstRequestTimeoutMs: FIRST_REQUEST_WINDOW_MS,
		});
		try {
			await listening.promise;
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			expect(delayed).toBe(true);
			await expectOwnBroker(runtimeDir);
			client.close();
			await broker;
		} finally {
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A client that reaches a broker already in its idle shutdown is dropped by it, and the broker
	// then goes away. The client dials again and starts a broker of its own while nothing answers.
	it("gets a new broker after reaching one that is already shutting down", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-handoff-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		const terminated = path.join(tempDir.path(), "terminated");
		const release = path.join(tempDir.path(), "release");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const first = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		// Counts the connections the old broker accepts once its shutdown is under way (the late
		// client's dials, which it drops), and lets the shutdown finish only after the first of them.
		const listen = IpcServer.listen.bind(IpcServer);
		let shuttingDown = false;
		let reachedWhileShuttingDown = 0;
		const spy = spyOn(IpcServer, "listen").mockImplementation((endpoint, options, accept) =>
			listen(endpoint, options, connection => {
				if (shuttingDown) {
					reachedWhileShuttingDown++;
					writeFileSync(release, "");
				}
				accept(connection);
			}),
		);
		restores.push(() => spy.mockRestore());
		const listening = Promise.withResolvers<void>();
		// The broker's stop grace (2 s, then SIGKILL) would end the hold below on its own under a stall;
		// set past the test's timeout, it leaves the gate as the only release.
		const broker = startBroker(projectDir, runtimeDir, {
			onListening: () => listening.resolve(),
			shutdownStopGraceMs: 60_000,
		});
		let late: DaemonBrokerClient | undefined;
		try {
			await listening.promise;
			// On SIGTERM the daemon holds the idle shutdown, and the endpoint, until the old broker has
			// accepted a late dial. It reports ready only once its handler is installed, so the
			// shutdown's SIGTERM cannot kill it outright.
			await first.request({
				op: "start",
				spec: {
					name: "holds-shutdown",
					application: process.execPath,
					args: [
						"-e",
						`const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(terminated)}, ""); setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 5); }); console.log("armed"); setInterval(() => {}, 1000);`,
					],
					env: {},
					cwd: projectDir,
					pty: false,
					ready: { log: "armed", timeoutMs: 15_000 },
					restart: "no",
					persist: false,
					detached: false,
				},
			});
			let shutDown = false;
			void broker.then(() => {
				shutDown = true;
			});
			first.close();
			// The idle shutdown has started: it is stopping the daemon.
			const deadline = performance.now() + 10_000;
			while (!existsSync(terminated) && performance.now() < deadline) await Bun.sleep(5);
			expect(existsSync(terminated), "the idle shutdown never stopped the daemon").toBe(true);
			expect(shutDown, "the broker finished shutting down before the late client dialled").toBe(false);
			shuttingDown = true;
			late = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			expect((await late.request({ op: "ping" })).op).toBe("ping");
			expect(reachedWhileShuttingDown, "no dial reached the broker while it was shutting down").toBeGreaterThan(0);
			await broker;
			const successor = await readLiveDaemonBrokerPid(runtimeDir);
			expect(successor).toBeDefined();
			expect(successor).not.toBe(process.pid);
			await late.request({ op: "shutdown" }).catch(() => undefined);
			if (successor !== undefined) await Process.fromPid(successor)?.waitForExit({ timeoutMs: 10_000 });
		} finally {
			writeFileSync(release, "");
			late?.close();
			first.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A listener that takes the client's connection and never answers its ping (a wedged broker, or
	// one whose endpoint another took over) must not hold the client's whole connect window: the
	// client also dials again and takes the broker that answers.
	it("takes a broker that answers while a connection it reached never answers its ping", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-held-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const held = Promise.withResolvers<void>();
		let heldClosed = false;
		const wedged = await IpcServer.listen(daemonBrokerEndpoint(runtimeDir), { framing: "lines" }, connection => {
			connection.start(
				() => {},
				() => {
					heldClosed = true;
				},
			);
			held.resolve();
		});
		let broker: Promise<void> | undefined;
		try {
			const answered = client.request({ op: "ping" });
			await held.promise;
			// The wedged listener's endpoint goes; the connection it took stays open, unanswered.
			await wedged.close();
			const listening = Promise.withResolvers<void>();
			broker = startBroker(projectDir, runtimeDir, { onListening: () => listening.resolve() });
			await listening.promise;
			expect((await answered).op).toBe("ping");
			await expectOwnBroker(runtimeDir);
			expect(heldClosed, "the client kept the unanswered connection").toBe(true);
		} finally {
			client.close();
			await broker?.catch(() => undefined);
			process.title = previousTitle;
		}
	}, 30_000);

	// A broker slow to answer every connection's first request (4.5 s here) still answers inside the
	// client's connect window: the client takes that answer, even with later dials open beside it.
	it("takes a slow broker's answer that comes inside the connect window", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-slow-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listen = IpcServer.listen.bind(IpcServer);
		let accepted = 0;
		const spy = spyOn(IpcServer, "listen").mockImplementation((endpoint, options, accept) =>
			listen(endpoint, options, connection => {
				accepted++;
				const start = connection.start.bind(connection);
				let first = true;
				connection.start = (onLine, onClose) =>
					start(line => {
						if (!first) return onLine(line);
						first = false;
						setTimeout(() => onLine(line), SLOW_FIRST_ANSWER_MS);
					}, onClose);
				accept(connection);
			}),
		);
		restores.push(() => spy.mockRestore());
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, { onListening: () => listening.resolve() });
		try {
			await listening.promise;
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			expect(accepted, "the client opened a connection for every second it waited").toBeLessThanOrEqual(4);
			client.close();
			await broker;
		} finally {
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// Closing the client ends its connect at once, whatever the connect is waiting for, and nothing of
	// that connect dials, starts a broker or holds a connection afterwards.
	describe("closing during a connect", () => {
		async function expectCloseEnds(
			client: DaemonBrokerClient,
			request: Promise<string>,
			counts: () => { dials: number; spawns: number },
		): Promise<void> {
			const closedAt = performance.now();
			client.close();
			expect(await request).toBe("Daemon broker client is closed");
			expect(performance.now() - closedAt, "the connect outlived the client's close").toBeLessThan(500);
			// The connect rejects only once it has stopped: nothing it does comes later.
			const atClose = counts();
			await nextTurn();
			expect(counts(), "the connect dialled or started a broker after the client closed").toEqual(atClose);
		}

		function settle(request: Promise<unknown>): Promise<string> {
			return request.then(
				() => "answered",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
		}

		function watchDials(gate?: Promise<IpcConnection>): { dials: number; spawns: number; dialled: Promise<void> } {
			const connect = IpcConnection.connect.bind(IpcConnection);
			const dialled = Promise.withResolvers<void>();
			const watched = { dials: 0, spawns: 0, dialled: dialled.promise };
			const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((endpoint, options) => {
				watched.dials++;
				dialled.resolve();
				return gate ?? connect(endpoint, options);
			});
			restores.push(() => dialSpy.mockRestore());
			const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
				watched.spawns++;
				return exitedBroker();
			}) as unknown as typeof Bun.spawn);
			restores.push(() => spawnSpy.mockRestore());
			return watched;
		}

		it("while it reads the token", async () => {
			using tempDir = TempDir.createSync("@omp-launch-dial-close-token-");
			const projectDir = path.join(tempDir.path(), "project");
			const runtimeDir = path.join(tempDir.path(), "runtime");
			await fs.mkdir(projectDir);
			const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			// A FIFO in the token's place: reading it waits for a writer.
			const token = path.join(runtimeDir, "broker.token");
			await fs.rm(token);
			expect(Bun.spawnSync(["mkfifo", token]).exitCode).toBe(0);
			const watched = watchDials();
			try {
				const request = settle(client.request({ op: "ping" }));
				await expectCloseEnds(client, request, () => watched);
				expect(watched.dials).toBe(0);
			} finally {
				client.close();
				// Let the read waiting on the FIFO finish.
				await fs.writeFile(token, "unblock");
			}
		}, 30_000);

		// The dial completes only after the close, with a real connection: the client closes it.
		it("while it dials", async () => {
			using tempDir = TempDir.createSync("@omp-launch-dial-close-dial-");
			const projectDir = path.join(tempDir.path(), "project");
			const runtimeDir = path.join(tempDir.path(), "runtime");
			await fs.mkdir(projectDir);
			const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			const endpoint = daemonBrokerEndpoint(runtimeDir);
			const lateClosed = Promise.withResolvers<void>();
			const sink = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
				connection.start(
					() => {},
					() => lateClosed.resolve(),
				);
			});
			const connect = IpcConnection.connect.bind(IpcConnection);
			const gate = Promise.withResolvers<IpcConnection>();
			const watched = watchDials(gate.promise);
			try {
				const request = settle(client.request({ op: "ping" }));
				await watched.dialled;
				await expectCloseEnds(client, request, () => watched);
				gate.resolve(await connect(endpoint, { framing: "lines", timeoutMs: 5_000 }));
				await lateClosed.promise;
			} finally {
				client.close();
				await sink.close();
			}
		}, 30_000);

		it("while it waits to dial again", async () => {
			using tempDir = TempDir.createSync("@omp-launch-dial-close-retry-");
			const projectDir = path.join(tempDir.path(), "project");
			const runtimeDir = path.join(tempDir.path(), "runtime");
			await fs.mkdir(projectDir);
			const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			const watched = watchDials();
			try {
				// Nothing listens: the first dial fails, the client starts a broker and waits to dial again.
				const request = settle(client.request({ op: "ping" }));
				const until = performance.now() + 10_000;
				while (watched.spawns === 0 && performance.now() < until) await nextTurn();
				expect(watched.spawns).toBe(1);
				await expectCloseEnds(client, request, () => watched);
			} finally {
				client.close();
			}
		}, 30_000);

		it("while its ping is unanswered", async () => {
			using tempDir = TempDir.createSync("@omp-launch-dial-close-ping-");
			const projectDir = path.join(tempDir.path(), "project");
			const runtimeDir = path.join(tempDir.path(), "runtime");
			await fs.mkdir(projectDir);
			const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			const held = Promise.withResolvers<void>();
			const heldClosed = Promise.withResolvers<void>();
			const wedged = await IpcServer.listen(daemonBrokerEndpoint(runtimeDir), { framing: "lines" }, connection => {
				connection.start(
					() => {},
					() => heldClosed.resolve(),
				);
				held.resolve();
			});
			const watched = watchDials();
			try {
				const request = settle(client.request({ op: "ping" }));
				await held.promise;
				// No listener from here on: a dial that went on would fail and start brokers.
				await wedged.close();
				await expectCloseEnds(client, request, () => watched);
				await heldClosed.promise;
			} finally {
				client.close();
			}
		}, 30_000);
	});

	// A client that keeps reconnecting (it holds completion sinks) backs off between attempts while
	// they keep failing, also when the broker answers the connection's ping but the request on it
	// then fails: only a request the broker serves shows the connection works. The delays are read
	// where the client schedules them, so neither a stall nor a late accept can make them look right.
	describe("reconnecting while attempts keep failing", () => {
		async function reconnectDelays(answer: (connection: IpcConnection, line: string, count: number) => void) {
			using tempDir = TempDir.createSync("@omp-launch-dial-backoff-");
			const projectDir = path.join(tempDir.path(), "project");
			const runtimeDir = path.join(tempDir.path(), "runtime");
			await fs.mkdir(projectDir);
			const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			const delays: number[] = [];
			const enough = Promise.withResolvers<void>();
			const setTimer = globalThis.setTimeout;
			const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
				callback: (...args: unknown[]) => void,
				ms?: number,
				...args: unknown[]
			) => {
				if (new Error().stack?.includes("#scheduleReconnect")) {
					delays.push(ms ?? 0);
					if (delays.length === RECONNECTS_OBSERVED) enough.resolve();
				}
				return setTimer(callback, ms, ...args);
			}) as typeof setTimeout);
			restores.push(() => timerSpy.mockRestore());
			const fake = await IpcServer.listen(daemonBrokerEndpoint(runtimeDir), { framing: "lines" }, connection => {
				let count = 0;
				connection.start(
					line => answer(connection, line, ++count),
					() => {},
				);
			});
			try {
				client.onCompletion("owner", () => {});
				const timedOut = Bun.sleep(15_000).then(() => "timed out");
				expect(await Promise.race([enough.promise.then(() => "reconnected"), timedOut])).toBe("reconnected");
				return delays;
			} finally {
				client.close();
				await fake.close();
			}
		}

		const reply = (connection: IpcConnection, line: string, ok: boolean): void => {
			const request: unknown = JSON.parse(line);
			const id = isRecord(request) && typeof request.id === "string" ? request.id : "unknown";
			connection.send(
				JSON.stringify(
					ok
						? { id, ok: true, result: { op: "ping" } }
						: { id, ok: false, error: "Daemon broker authentication failed" },
				),
			);
		};

		// Each delay doubles from 50 ms and stays at the 2 s cap.
		const BACKOFF = [50, 100, 200, 400, 800, 1_600, 2_000, 2_000];

		it("when the broker refuses the client", async () => {
			expect(
				await reconnectDelays((connection, line) => {
					reply(connection, line, false);
					connection.end();
				}),
			).toEqual(BACKOFF);
		}, 30_000);

		it("when the broker answers the ping and drops the request", async () => {
			expect(
				await reconnectDelays((connection, line, count) => {
					if (count === 1) reply(connection, line, true);
					else connection.destroy();
				}),
			).toEqual(BACKOFF);
		}, 30_000);
	});

	// A client whose connect window runs out while nothing answers starts no broker it then does not
	// dial: every start is followed by a dial. Staged so a start is due when the window ends: a
	// listener takes the first dial and goes, starts follow while nothing listens, and a listener that
	// never answers takes a dial whose wait for an answer runs to the end of the window. Timers run on
	// whole milliseconds and can fire before performance.now() reaches their time: here every timer
	// fires 10 ms early, so a window that ends on a timer's word, not on the clock's, ends early.
	it("starts no broker after its last dial when nothing ever answers", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-deadline-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dials: number[] = [];
		const spawns: number[] = [];
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			dials.push(performance.now());
			return connect(target, options);
		});
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			spawns.push(performance.now());
			return exitedBroker();
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		const setTimer = globalThis.setTimeout;
		const earlySpy = spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			ms?: number,
			...args: unknown[]
		) => setTimer(callback, typeof ms === "number" && ms >= 20 ? ms - 10 : ms, ...args)) as typeof setTimeout);
		restores.push(() => earlySpy.mockRestore());
		const held: IpcConnection[] = [];
		const takeAndHold = (connection: IpcConnection): void => {
			held.push(connection);
			connection.start(
				() => {},
				() => {},
			);
		};
		let lateAccepted = 0;
		const firstTaken = Promise.withResolvers<void>();
		let late: IpcServer | undefined;
		const first = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			takeAndHold(connection);
			firstTaken.resolve();
		});
		try {
			const error = client.request({ op: "ping" }).then(
				() => "answered",
				(failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
			);
			await firstTaken.promise;
			const startedAt = performance.now();
			await first.close();
			// 8.5 s into the 10 s window: the next dial waits up to 2 s for an answer, past the window's end.
			await Bun.sleep(8_500 - (performance.now() - startedAt));
			late = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
				lateAccepted++;
				takeAndHold(connection);
			});
			expect(await error).toContain("Failed to start daemon broker");
			// The staging holds: the dial whose answer wait runs to the window's end reached the late listener.
			expect(lateAccepted, "no dial reached the listener that never answers").toBeGreaterThan(0);
			expect(spawns.length).toBeGreaterThan(0);
			expect(spawns.at(-1)!, "the client started a broker after its last dial").toBeLessThan(dials.at(-1)!);
			// The window starts no later than the first dial; a start in its last retry wait (50 ms) has
			// no time left for the dial it is for.
			expect(spawns.at(-1)!, "the client started a broker with no time left to dial it").toBeLessThan(
				dials[0]! + 10_000 - 50,
			);
		} finally {
			client.close();
			for (const connection of held) connection.destroy();
			await late?.close();
		}
	}, 30_000);

	// While nothing listens the client dials and starts brokers only inside its 10 s window.
	it("dials and starts brokers only inside its connect window", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-window-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dials: number[] = [];
		const spawns: number[] = [];
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			dials.push(performance.now());
			return connect(target, options);
		});
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			spawns.push(performance.now());
			return exitedBroker();
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			const error = await client.request({ op: "ping" }).then(
				() => "answered",
				(failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
			);
			expect(error).toContain("Failed to start daemon broker");
			// The window starts no later than the first dial.
			const windowEnd = dials[0]! + 10_000;
			expect(dials.at(-1)!, "the client dialled after its window ended").toBeLessThan(windowEnd);
			expect(spawns.at(-1)!, "the client started a broker after its window ended").toBeLessThan(windowEnd);
		} finally {
			client.close();
		}
	}, 30_000);

	// A close that lands after the broker answered but before the client took the connection
	// leaves nothing behind: the caller's request is never sent, and the connection is closed. The
	// close is tried at each microtask depth after the answer is delivered, so it lands in every gap.
	it("sends nothing and keeps no connection when it is closed while it takes an answered connection", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-adopt-close-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				line => {
					const request: unknown = JSON.parse(line);
					const id = isRecord(request) && typeof request.id === "string" ? request.id : "unknown";
					connection.send(JSON.stringify({ id, ok: true, result: { op: "ping", projectDir } }));
				},
				() => {},
			);
		});
		const connect = IpcConnection.connect.bind(IpcConnection);
		let closeAfterAnswer: (() => void) | undefined;
		let closed = false;
		let sentAfterClose = 0;
		const dialled: IpcConnection[] = [];
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const connection = await connect(target, options);
			dialled.push(connection);
			const start = connection.start.bind(connection);
			const send = connection.send.bind(connection);
			let answered = false;
			connection.start = (onLine, onClose) =>
				start(line => {
					onLine(line);
					if (answered) return;
					answered = true;
					closeAfterAnswer?.();
				}, onClose);
			connection.send = frame => {
				if (closed) sentAfterClose++;
				return send(frame);
			};
			return connection;
		});
		restores.push(() => dialSpy.mockRestore());
		try {
			for (let depth = 0; depth <= 30; depth++) {
				const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
				closed = false;
				closeAfterAnswer = () => {
					let tick = Promise.resolve();
					for (let index = 0; index < depth; index++) tick = tick.then();
					void tick.then(() => {
						closed = true;
						client.close();
					});
				};
				await client.request({ op: "ping" }).catch(() => undefined);
				await nextTurn();
				expect(sentAfterClose, `a request went out after a close at microtask depth ${depth}`).toBe(0);
				expect(
					dialled.every(connection => connection.closed),
					`a connection stayed open after a close at microtask depth ${depth}`,
				).toBe(true);
			}
		} finally {
			closeAfterAnswer = undefined;
			await fake.close();
		}
	}, 30_000);

	// A connection that answered and then closed before the client took it is no connection: the
	// client takes the live one it dialled beside it instead.
	it("takes a live connection over one that answered and then closed", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-dead-answer-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const answerLine = (connection: IpcConnection, line: string): void => {
			const request: unknown = JSON.parse(line);
			const id = isRecord(request) && typeof request.id === "string" ? request.id : "unknown";
			connection.send(JSON.stringify({ id, ok: true, result: { op: "ping", projectDir } }));
		};
		// The first connection's ping is answered only when the client is dialling again, and the
		// connection then ends; every later connection is answered at once.
		let firstServed: { connection: IpcConnection; line: string } | undefined;
		const firstHello = Promise.withResolvers<void>();
		let accepted = 0;
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			const index = ++accepted;
			connection.start(
				line => {
					if (index === 1 && !firstServed) {
						firstServed = { connection, line };
						firstHello.resolve();
						return;
					}
					answerLine(connection, line);
				},
				() => {},
			);
		});
		const connect = IpcConnection.connect.bind(IpcConnection);
		const firstClosedAtClient = Promise.withResolvers<void>();
		let dials = 0;
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const dial = ++dials;
			if (dial === 2) {
				// While this dial is out: answer the first connection, end it, and let the client see both.
				await firstHello.promise;
				answerLine(firstServed!.connection, firstServed!.line);
				firstServed!.connection.end();
				await firstClosedAtClient.promise;
				await nextTurn();
			}
			const connection = await connect(target, options);
			if (dial === 1) {
				const start = connection.start.bind(connection);
				connection.start = (onLine, onClose) =>
					start(onLine, reason => {
						onClose(reason);
						firstClosedAtClient.resolve();
					});
			}
			return connection;
		});
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation(exitedBroker as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			const result = await client.request({ op: "ping" }).then(
				answer => answer.op,
				(failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
			);
			expect(result).toBe("ping");
			expect(accepted).toBe(2);
		} finally {
			client.close();
			await fake.close();
		}
	}, 30_000);

	// Native IPC marks a socket closed before it runs the socket's close callback, so an answered
	// connection can be dead by the time the client takes one. The client takes only a connection
	// that is open as it takes it: while another of its connections is still open, a dead one never
	// becomes the client's. The death is tried at each microtask depth after the answer is delivered,
	// so it lands in every gap before the client takes a connection.
	it("never takes an answered connection that died before it was taken while another is open", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-dead-at-take-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		// Holds each connection's ping until the test answers it; serves every later request at once.
		let pings: { connection: IpcConnection; line: string }[] = [];
		let bothPinged = Promise.withResolvers<void>();
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			let first = true;
			connection.start(
				line => {
					if (!first) return answerPing(connection, line, projectDir);
					first = false;
					pings.push({ connection, line });
					if (pings.length === 2) bothPinged.resolve();
				},
				() => {},
			);
		});
		const connect = IpcConnection.connect.bind(IpcConnection);
		let dialled: IpcConnection[] = [];
		let afterFirstAnswer: (() => void) | undefined;
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const connection = await connect(target, options);
			if (dialled.push(connection) === 1) {
				const start = connection.start.bind(connection);
				let answered = false;
				connection.start = (onLine, onClose) =>
					start(line => {
						onLine(line);
						if (answered) return;
						answered = true;
						afterFirstAnswer?.();
					}, onClose);
			}
			return connection;
		});
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation(exitedBroker as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		let deathsBeforeTake = 0;
		try {
			for (let depth = 0; depth <= 12; depth++) {
				pings = [];
				bothPinged = Promise.withResolvers<void>();
				dialled = [];
				const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
				let secondOpenAtDeath = false;
				afterFirstAnswer = () =>
					atMicrotaskDepth(depth, () => {
						secondOpenAtDeath = !dialled[1]!.closed;
						dialled[0]!.destroy();
						answerPing(pings[1]!.connection, pings[1]!.line, projectDir);
					});
				try {
					const outcome = client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
					await bothPinged.promise;
					answerPing(pings[0]!.connection, pings[0]!.line, projectDir);
					const result = await outcome;
					if (secondOpenAtDeath) {
						deathsBeforeTake++;
						expect(result, `took a connection that died at microtask depth ${depth}`).toBe("ping");
					}
				} finally {
					client.close();
				}
			}
			// The sweep reached the gap: some deaths came while the client still had a choice.
			expect(deathsBeforeTake).toBeGreaterThan(0);
		} finally {
			afterFirstAnswer = undefined;
			await fake.close();
		}
	}, 30_000);

	// A close that lands after a dial completes but before the client greets the new connection sends
	// nothing on it, and closes it. The close is tried at each microtask depth after the dial completes.
	it("sends no greeting on a connection whose dial completed just before the client closed", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-close-greet-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				() => {},
				() => {},
			);
		});
		const connect = IpcConnection.connect.bind(IpcConnection);
		let closeAfterDial: (() => void) | undefined;
		let closed = false;
		let sentAfterClose = 0;
		const dialled: IpcConnection[] = [];
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const connection = await connect(target, options);
			dialled.push(connection);
			const send = connection.send.bind(connection);
			connection.send = frame => {
				if (closed) sentAfterClose++;
				return send(frame);
			};
			closeAfterDial?.();
			return connection;
		});
		restores.push(() => dialSpy.mockRestore());
		try {
			for (let depth = 0; depth <= 10; depth++) {
				const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
				closed = false;
				closeAfterDial = () =>
					atMicrotaskDepth(depth, () => {
						closed = true;
						client.close();
					});
				expect(await client.request({ op: "ping" }).then(() => "answered", failureMessage)).toBe(
					"Daemon broker client is closed",
				);
				await nextTurn();
				expect(sentAfterClose, `a greeting went out after a close at microtask depth ${depth}`).toBe(0);
				expect(
					dialled.every(connection => connection.closed),
					`a connection stayed open after a close at microtask depth ${depth}`,
				).toBe(true);
			}
		} finally {
			closeAfterDial = undefined;
			await fake.close();
		}
	}, 30_000);

	// At the deadline, on a clock the test controls: a stall carries the client past its window after a
	// broker start, and the broker it started has already exited (as one that found the scope lease
	// held does). The client then dials nothing more and fails, naming the broker it could not reach.
	it("dials nothing more after a start that a stall carried past its window once that broker has exited", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-start-stall-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const clock = performance.now.bind(performance);
		let offset = 0;
		const clockSpy = spyOn(performance, "now").mockImplementation(() => clock() + offset);
		restores.push(() => clockSpy.mockRestore());
		const events: string[] = [];
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			events.push("dial");
			return connect(target, options);
		});
		restores.push(() => dialSpy.mockRestore());
		// The start stalls the client past its 10 s window.
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			events.push("start");
			offset += 10_100;
			return exitedBroker();
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			const result = await client.request({ op: "ping" }).then(() => "answered", failureMessage);
			expect(result).toContain("Failed to start daemon broker");
			expect(result).toContain(daemonBrokerEndpoint(runtimeDir));
			expect(events).toEqual(["dial", "start"]);
		} finally {
			client.close();
		}
	}, 30_000);

	// The stall of ts-ca's relay row, on a clock the test controls: the client stalls with the broker
	// it started, wakes past its window, and that broker still lives. The client dials again: it waits
	// for the broker it started while that process lives.
	it("dials again after a start that a stall carried past its window while that broker lives", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-start-stall-live-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const clock = performance.now.bind(performance);
		let offset = 0;
		const clockSpy = spyOn(performance, "now").mockImplementation(() => clock() + offset);
		restores.push(() => clockSpy.mockRestore());
		const events: string[] = [];
		const dialAfterStart = Promise.withResolvers<void>();
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			events.push("dial");
			if (events.includes("start")) dialAfterStart.resolve();
			return connect(target, options);
		});
		restores.push(() => dialSpy.mockRestore());
		// The start stalls the client past its 10 s window; the broker it started never exits.
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			events.push("start");
			offset += 10_100;
			return liveBroker();
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			const result = client.request({ op: "ping" }).then(() => "answered", failureMessage);
			const dialled = await Promise.race([dialAfterStart.promise.then(() => true), result.then(() => false)]);
			expect(dialled, "the client failed without dialling the broker it started").toBeTrue();
			expect(events.slice(0, 3)).toEqual(["dial", "start", "dial"]);
			client.close();
			expect(await result).toBe("Daemon broker client is closed");
		} finally {
			client.close();
		}
	}, 30_000);

	// The broker the client started answers and then dies, both before the client looks again: it
	// takes the answered connection, not the crash. The answer and the exit are delivered together at
	// each microtask depth after the client's wait between dials ends, so they land in every gap.
	it("takes a connection that answered in the same turn the broker it started crashed", async () => {
		for (let depth = 0; depth <= 8; depth++) {
			using tempDir = TempDir.createSync("@omp-launch-dial-answer-crash-");
			const projectDir = path.join(tempDir.path(), "project");
			const runtimeDir = path.join(tempDir.path(), "runtime");
			await fs.mkdir(projectDir);
			const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
			const endpoint = daemonBrokerEndpoint(runtimeDir);
			// A listener that holds the client's ping unanswered until the test answers it itself.
			let answering = false;
			let pingLine: string | undefined;
			const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
				connection.start(
					line => {
						if (answering) answerPing(connection, line, projectDir);
						else pingLine ??= line;
					},
					() => {},
				);
			});
			// The first dial finds nothing, so the client starts a broker; the next reaches the listener,
			// and the test keeps that connection's line handler to deliver the answer through.
			const connect = IpcConnection.connect.bind(IpcConnection);
			let dials = 0;
			let deliver: ((line: string) => void) | undefined;
			const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
				if (++dials === 1) throw new Error(`connect ${target}: No such file or directory (os error 2)`);
				const connection = await connect(target, options);
				const start = connection.start.bind(connection);
				connection.start = (onLine, onClose) => {
					deliver = onLine;
					return start(onLine, onClose);
				};
				return connection;
			});
			const crash = crashableBroker();
			const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => crash.child) as unknown as typeof Bun.spawn);
			// Once the ping is held, the client's answer wait runs out and its next wait between dials
			// (50 ms) ends; the answer and the crash arrive together `depth` microtasks later.
			const setTimer = globalThis.setTimeout;
			let injected = false;
			const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
				callback: (...args: unknown[]) => void,
				ms?: number,
				...args: unknown[]
			) => {
				if (injected || pingLine === undefined || typeof ms !== "number" || ms > 50) {
					return setTimer(callback, ms, ...args);
				}
				injected = true;
				return setTimer(() => {
					callback(...args);
					atMicrotaskDepth(depth, () => {
						const request: unknown = JSON.parse(pingLine!);
						const id = isRecord(request) && typeof request.id === "string" ? request.id : "unknown";
						answering = true;
						deliver!(JSON.stringify({ id, ok: true, result: { op: "ping", projectDir } }));
						crash.exit(1);
					});
				}, ms);
			}) as typeof setTimeout);
			try {
				const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
				expect(injected, "the staging never held a ping").toBeTrue();
				expect(result, `answer and crash delivered at microtask depth ${depth}`).toBe("ping");
			} finally {
				timerSpy.mockRestore();
				spawnSpy.mockRestore();
				dialSpy.mockRestore();
				client.close();
				await fake.close();
			}
		}
	}, 60_000);

	// The broker the client started crashes while a connection the client dialled stays open and
	// unanswered: the crash ends the client's wait for an answer, and the client reports it at once.
	it("reports a crash of the broker it started at once while a connection is open and unanswered", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-crash-open-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const crash = crashableBroker();
		let crashedAt: number | undefined;
		let pings = 0;
		// A listener that never answers. The client's third connection waits 4 s for an answer; the
		// broker crashes as that connection's ping arrives.
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				() => {
					if (++pings !== 3) return;
					crashedAt = performance.now();
					crash.exit(1);
				},
				() => {},
			);
		});
		const connect = IpcConnection.connect.bind(IpcConnection);
		let dials = 0;
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			if (++dials === 1)
				return Promise.reject(new Error(`connect ${target}: No such file or directory (os error 2)`));
			return connect(target, options);
		});
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => crash.child) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			expect(crashedAt, "the staging never crashed the broker").toBeDefined();
			expect(result).toContain("exited with code 1 before it answered this client");
			const reportedAfter = performance.now() - crashedAt!;
			expect(reportedAfter, "the client went on waiting for an answer after its broker crashed").toBeLessThan(1_500);
		} finally {
			client.close();
			await fake.close();
		}
	}, 30_000);

	// A refusal and an answer on two connections both settle while the client dials again: the client
	// takes the connection that answered. A broker that serves the caller wins over another's refusal.
	it("takes an answered connection over a refusal that settled in the same wait", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-answer-over-refusal-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		// Holds each connection's ping until the test answers it; serves every later request at once.
		const pings: { connection: IpcConnection; line: string }[] = [];
		const twoPinged = Promise.withResolvers<void>();
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			let first = true;
			connection.start(
				line => {
					if (!first) return answerPing(connection, line, projectDir);
					first = false;
					pings.push({ connection, line });
					if (pings.length === 2) twoPinged.resolve();
				},
				() => {},
			);
		});
		// The third dial waits until both earlier connections have settled at the client.
		const connect = IpcConnection.connect.bind(IpcConnection);
		const thirdDial = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let settledAtClient = 0;
		const bothSettled = Promise.withResolvers<void>();
		let dials = 0;
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const dial = ++dials;
			if (dial === 3) {
				thirdDial.resolve();
				await release.promise;
			}
			const connection = await connect(target, options);
			if (dial <= 2) {
				const start = connection.start.bind(connection);
				let first = true;
				connection.start = (onLine, onClose) =>
					start(line => {
						onLine(line);
						if (!first) return;
						first = false;
						if (++settledAtClient === 2) bothSettled.resolve();
					}, onClose);
			}
			return connection;
		});
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation(exitedBroker as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			const outcome = client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			await twoPinged.promise;
			await thirdDial.promise;
			answerPing(pings[0]!.connection, pings[0]!.line, projectDir);
			const refused: unknown = JSON.parse(pings[1]!.line);
			const refusedId = isRecord(refused) && typeof refused.id === "string" ? refused.id : "unknown";
			pings[1]!.connection.send(
				JSON.stringify({ id: refusedId, ok: false, error: "Daemon broker authentication failed" }),
			);
			await bothSettled.promise;
			release.resolve();
			expect(await outcome).toBe("ping");
		} finally {
			release.resolve();
			client.close();
			await fake.close();
		}
	}, 30_000);

	// An answer that reached the client while it dialled again is read before anything else follows a
	// failed dial: the client takes that connection and starts no broker.
	it("takes a connection that answered during a failed dial instead of starting a broker", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-answer-before-start-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		// Holds the first ping until the test answers it; serves every later request at once.
		const firstPing = Promise.withResolvers<{ connection: IpcConnection; line: string }>();
		let pinged = false;
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			let first = true;
			connection.start(
				line => {
					if (!first || pinged) return answerPing(connection, line, projectDir);
					first = false;
					pinged = true;
					firstPing.resolve({ connection, line });
				},
				() => {},
			);
		});
		// The second dial fails, but only once the first connection's answer has reached the client.
		const connect = IpcConnection.connect.bind(IpcConnection);
		const answeredAtClient = Promise.withResolvers<void>();
		let dials = 0;
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const dial = ++dials;
			if (dial === 2) {
				const held = await firstPing.promise;
				answerPing(held.connection, held.line, projectDir);
				await answeredAtClient.promise;
				await nextTurn();
				throw new Error(`connect ${target}: No such file or directory (os error 2)`);
			}
			const connection = await connect(target, options);
			if (dial === 1) {
				const start = connection.start.bind(connection);
				let first = true;
				connection.start = (onLine, onClose) =>
					start(line => {
						onLine(line);
						if (!first) return;
						first = false;
						answeredAtClient.resolve();
					}, onClose);
			}
			return connection;
		});
		restores.push(() => dialSpy.mockRestore());
		let starts = 0;
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			starts++;
			throw new Error("broker start refused");
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		try {
			expect(await client.request({ op: "ping" }).then(answer => answer.op, failureMessage)).toBe("ping");
			expect(starts, "the client started a broker while a connection had answered").toBe(0);
		} finally {
			client.close();
			await fake.close();
		}
	}, 30_000);

	/**
	 * Run `inject` inside the client's first clock read after a dial failed (the read its start decision
	 * uses), once that read is at least `afterMs` past the clock `since()` gives: once, or at every such
	 * read (`every`). The client reads the clock right after it last looked for an answer and a crash
	 * and before it decides on a start, so what `inject` sets in motion lands at the earliest moment
	 * those looks can no longer see it. Returns whether it ran.
	 */
	function injectAtStartDecision(
		afterMs: number,
		since: () => number | undefined,
		inject: () => void,
		every = false,
	): () => boolean {
		const clock = performance.now.bind(performance);
		let dialFailed = false;
		let fired = false;
		const connectSpy = spyOn(IpcConnection, "connect").mockImplementation(target => {
			dialFailed = true;
			return Promise.reject(new Error(`connect ${target}: No such file or directory (os error 2)`));
		});
		const clockSpy = spyOn(performance, "now").mockImplementation(() => {
			const now = clock();
			const from = since();
			if (dialFailed) {
				dialFailed = false;
				if ((every || !fired) && from !== undefined && now - from >= afterMs) {
					fired = true;
					inject();
				}
			}
			return now;
		});
		restores.push(
			() => connectSpy.mockRestore(),
			() => clockSpy.mockRestore(),
		);
		return () => fired;
	}

	// The broker the client started crashes just after the client last looked for a crash and before it
	// decides whether to start another: the decision sees what that look saw, so the client starts no
	// second broker, and reports the crash on its next look.
	it("reports a crash that lands just before its start decision and starts no second broker", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-crash-decision-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, {
			runtimeDir,
			idleGraceMs: IDLE_GRACE_MS,
			startupTimeoutMs: 10_000,
		});
		const crash = crashableBroker();
		let firstStartAt: number | undefined;
		let startsAfterCrash = 0;
		const clock = performance.now.bind(performance);
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			if (firstStartAt === undefined) {
				firstStartAt = clock();
				return crash.child;
			}
			if (crash.child.exitCode !== null) startsAfterCrash++;
			return liveBroker();
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		// Past the 1 s after which a broker that has exited would be started again.
		const fired = injectAtStartDecision(
			1_100,
			() => firstStartAt,
			() => crash.exit(1),
		);
		try {
			const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			expect(fired(), "the staging never reached a start decision").toBeTrue();
			expect(startsAfterCrash, "the client started a broker after the one it started crashed").toBe(0);
			expect(result).toContain("exited with code 1 before it answered this client");
		} finally {
			client.close();
		}
	}, 40_000);

	// A start is decided in the same step as the client's last look for an answer: no other task runs
	// between them, so no answer can arrive unseen and be followed by a broker start (as a pause there
	// would allow, starting a broker though a connection had answered).
	it("decides a broker start in the same step as its last look for an answer", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-start-step-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		let firstStartAt: number | undefined;
		// The microtasks run since the client's latest decision read, counted afresh at each one.
		let tasks = 0;
		let generation = 0;
		let tasksAtSecondStart: number | undefined;
		const secondStart = Promise.withResolvers<void>();
		const clock = performance.now.bind(performance);
		// Each start returns a broker that has exited with code 0 (it found the scope lease held), so the
		// client starts again once 1 s has passed.
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			if (firstStartAt === undefined) firstStartAt = clock();
			else if (tasksAtSecondStart === undefined) {
				tasksAtSecondStart = tasks;
				secondStart.resolve();
			}
			return exitedBroker();
		}) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		// From each clock read of a decision past 950 ms on, count the microtasks that run (the client
		// starts again at the first decision 1 s after its start).
		const fired = injectAtStartDecision(
			950,
			() => firstStartAt,
			() => {
				const mine = ++generation;
				tasks = 0;
				const count = (): void => {
					if (mine !== generation) return;
					tasks++;
					if (tasks < 100) queueMicrotask(count);
				};
				queueMicrotask(count);
			},
			true,
		);
		try {
			const result = client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			await Promise.race([secondStart.promise, result]);
			expect(fired(), "the staging never reached a start decision").toBeTrue();
			expect(tasksAtSecondStart, "the decision came before the client started a broker again").toBeDefined();
			expect(tasksAtSecondStart, "other tasks ran between the look for an answer and the start").toBe(0);
			client.close();
			await result;
		} finally {
			client.close();
		}
	}, 30_000);

	// Past the window the client reads whether a broker holds the scope lease before its final dial; an
	// answer that arrives while it reads is taken, not dropped with the connection it came on.
	it("takes an answer that arrives while it reads the lease holder after the window", async () => {
		using tempDir = TempDir.createSync("@omp-launch-dial-holder-answer-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const client = await createDaemonBrokerClient(projectDir, {
			runtimeDir,
			idleGraceMs: IDLE_GRACE_MS,
			startupTimeoutMs: 10_000,
		});
		const endpoint = daemonBrokerEndpoint(runtimeDir);
		const clock = performance.now.bind(performance);
		let offset = 0;
		const clockSpy = spyOn(performance, "now").mockImplementation(() => clock() + offset);
		restores.push(() => clockSpy.mockRestore());
		const crash = crashableBroker();
		// A listener that holds the client's ping until the test answers it.
		let held: { connection: IpcConnection; line: string } | undefined;
		const fake = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connection.start(
				line => {
					// Once the held ping is answered, the listener answers what follows (the request).
					if (held) {
						if (readHolder) answerPing(connection, line, projectDir);
						return;
					}
					held = { connection, line };
					// The window passes while the broker the client started still lives; then that broker
					// exits with code 0 (it found the scope lease held).
					setTimeout(() => {
						offset += 11_000;
						crash.exit(0);
					}, 50);
				},
				() => {},
			);
		});
		// The first dial finds nothing, so the client starts its broker; the second reaches the listener;
		// later ones find nothing.
		const connect = IpcConnection.connect.bind(IpcConnection);
		let dials = 0;
		const dialSpy = spyOn(IpcConnection, "connect").mockImplementation((target, options) =>
			++dials === 2
				? connect(target, options)
				: Promise.reject(new Error(`connect ${target}: No such file or directory (os error 2)`)),
		);
		restores.push(() => dialSpy.mockRestore());
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => crash.child) as unknown as typeof Bun.spawn);
		restores.push(() => spawnSpy.mockRestore());
		// While the client reads the lease holder, the listener answers; the read finds none.
		let readHolder = false;
		const holderSpy = spyOn(presence, "readLiveDaemonBrokerPid").mockImplementation(async () => {
			readHolder = true;
			answerPing(held!.connection, held!.line, projectDir);
			await Bun.sleep(300);
			return undefined;
		});
		restores.push(() => holderSpy.mockRestore());
		try {
			const result = await client.request({ op: "ping" }).then(answer => answer.op, failureMessage);
			expect(readHolder, "the staging never reached the read of the lease holder").toBeTrue();
			expect(result).toBe("ping");
		} finally {
			client.close();
			await fake.close();
		}
	}, 30_000);
});
