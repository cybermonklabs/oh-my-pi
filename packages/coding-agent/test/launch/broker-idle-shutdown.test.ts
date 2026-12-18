// Integration test — real timers are required (ts-no-test-timers exception): this drives the actual
// daemon broker over its unix socket and running a real child process, and its idle shutdown is a
// real timer. Fake timers cannot control the OS process-exit promise or the socket RPC. Shutdown is
// observed by awaiting the broker's own run() promise — its resolution IS the signal. The tests that
// need the broker NOT to shut down race that promise against a bound several times the idle grace:
// the broker they guard against shuts down within the grace, so the bound only decides how long a
// regression takes to show. The tests that need it to shut down race it against a bound short of
// the hold they guard against (the 10 s first-client window, or a peer that never leaves), so a
// stall of the box can delay the shutdown without failing the test, and the defect still fails it.
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type DaemonBrokerStartOptions, startDaemonBrokerFromEnvironment } from "../../src/launch/broker";
import { createDaemonBrokerClient } from "../../src/launch/client";
import { daemonBrokerEndpoint, probeBrokerEndpoint } from "../../src/launch/paths";
import {
	DAEMON_BROKER_CONNECT_TIMEOUT_MS,
	DAEMON_IDLE_GRACE_ENV,
	DAEMON_PROJECT_DIR_ENV,
	DAEMON_RUNTIME_DIR_ENV,
} from "../../src/launch/protocol";
import { expectOwnBroker } from "./helpers";

const IDLE_GRACE_MS = 100;
/** Several idle graces: a broker that idles out while a client is on its way has shut down by then. */
const PAST_IDLE_GRACE_MS = 1_000;
/** Half the first-client window: a broker that idles out has done so by then; one held by the window has not. */
const SHUTDOWN_BOUND_MS = DAEMON_BROKER_CONNECT_TIMEOUT_MS / 2;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

function startBroker(
	projectDir: string,
	runtimeDir: string,
	idleGraceMs: number,
	options: DaemonBrokerStartOptions = {},
): Promise<void> {
	const previousProjectDir = process.env[DAEMON_PROJECT_DIR_ENV];
	const previousRuntimeDir = process.env[DAEMON_RUNTIME_DIR_ENV];
	const previousGrace = process.env[DAEMON_IDLE_GRACE_ENV];
	process.env[DAEMON_PROJECT_DIR_ENV] = projectDir;
	process.env[DAEMON_RUNTIME_DIR_ENV] = runtimeDir;
	process.env[DAEMON_IDLE_GRACE_ENV] = String(idleGraceMs);
	const broker = startDaemonBrokerFromEnvironment(options);
	restoreEnv(DAEMON_PROJECT_DIR_ENV, previousProjectDir);
	restoreEnv(DAEMON_RUNTIME_DIR_ENV, previousRuntimeDir);
	restoreEnv(DAEMON_IDLE_GRACE_ENV, previousGrace);
	return broker;
}

describe("daemon broker idle shutdown", () => {
	it("shuts down after its last persistent daemon exits with no clients", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);

		const previousTitle = process.title;
		// Create the client (writes broker.token) before starting the broker, which reads that token.
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: 100 });
		const broker = startBroker(projectDir, runtimeDir, 100);
		try {
			// A persistent daemon that outlives the first idle-shutdown timer (100ms) and then
			// self-exits (~300ms). restart:"no" so its exit is terminal.
			const started = await client.request({
				op: "start",
				spec: {
					name: "persistent-temp",
					application: process.execPath,
					args: ["-e", "setTimeout(() => {}, 300)"],
					env: {},
					cwd: projectDir,
					pty: false,
					restart: "no",
					persist: true,
					detached: false,
				},
			});
			expect(started.op).toBe("start");

			// Disconnect the final client. The broker keeps the persistent daemon alive, so the
			// idle timer this arms fires while the daemon is still live and returns without rearming.
			client.close();

			// When the daemon self-exits, terminal settlement must rearm idle shutdown; the broker
			// then releases its lease and run() resolves. Awaiting the broker promise IS the shutdown
			// signal. Before the fix nothing rearmed, so this await never resolved and the test timed
			// out — the regression this guards.
			await broker;
		} finally {
			process.title = previousTitle;
		}
	}, 30_000);

	// The client that starts a broker gives it the client's whole connect window to start listening and
	// keeps dialling until then (client.ts, #connectOnce), but spawns only once. A broker that idles out
	// before that client reaches it leaves the client dialling a removed socket until its window ends
	// ("Failed to start daemon broker ... after 10s"), or drops it mid-request ("Daemon broker
	// connection closed").
	it("serves a client that reaches it after the idle grace, within a starting client's connect window", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-first-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, { onListening: () => listening.resolve() });
		try {
			await listening.promise;
			// The client is slow to arrive, as one on a loaded host is: several idle graces pass first.
			const shutDown = await Promise.race([
				broker.then(() => true),
				Bun.sleep(PAST_IDLE_GRACE_MS).then(() => false),
			]);
			expect(shutDown, "the broker shut down before the client that started it connected").toBe(false);
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			await expectOwnBroker(runtimeDir);
			client.close();
			await broker;
		} finally {
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A client whose connection the broker has accepted is connecting, whether or not its first request
	// has been read yet: an idle check that counts only clients that sent one drops it.
	it("keeps a connection it accepted before the connection's first request when its last client leaves", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-accepted-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, { onListening: () => listening.resolve() });
		let connecting: IpcConnection | undefined;
		try {
			await listening.promise;
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			const token = (await Bun.file(path.join(runtimeDir, "broker.token")).text()).trim();
			connecting = await IpcConnection.connect(daemonBrokerEndpoint(runtimeDir), {
				framing: "lines",
				timeoutMs: 5_000,
			});
			const answer = Promise.withResolvers<string>();
			const closed = Promise.withResolvers<void>();
			connecting.start(
				line => answer.resolve(line),
				() => closed.resolve(),
			);
			client.close();
			const dropped = await Promise.race([
				closed.promise.then(() => true),
				Bun.sleep(PAST_IDLE_GRACE_MS).then(() => false),
			]);
			expect(dropped, "the broker dropped a connection it accepted once its last client left").toBe(false);
			connecting.send(JSON.stringify({ id: "late", token, operation: { op: "ping" } }));
			expect(JSON.parse(await answer.promise)).toMatchObject({ id: "late", ok: true, result: { op: "ping" } });
			connecting.destroy();
			await broker;
		} finally {
			connecting?.destroy();
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// An endpoint probe (paths.ts, probeBrokerEndpoint) connects and closes without a request. It is no
	// client that came and went: the client that started the broker may still be on its way.
	it("keeps its first-client window across a connection that closes without a request", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-probe-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, { onListening: () => listening.resolve() });
		try {
			await listening.promise;
			expect(await probeBrokerEndpoint(daemonBrokerEndpoint(runtimeDir))).toBe("live");
			const shutDown = await Promise.race([
				broker.then(() => true),
				Bun.sleep(PAST_IDLE_GRACE_MS).then(() => false),
			]);
			expect(shutDown, "an endpoint probe cut the first-client window to the idle grace").toBe(false);
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			await expectOwnBroker(runtimeDir);
			client.close();
			await broker;
		} finally {
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A connection with another token (as from a client whose token file was replaced under a running
	// broker) is refused. It must not keep the broker for as long as its peer keeps it open: the broker
	// ends it. The peer here is a raw connection that never closes on its own, as a production client,
	// which closes a refused connection itself, would not show.
	it("ends a connection whose first request fails authentication, and idles out without it", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-stale-token-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, { onListening: () => listening.resolve() });
		let stale: IpcConnection | undefined;
		try {
			await listening.promise;
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			stale = await IpcConnection.connect(daemonBrokerEndpoint(runtimeDir), { framing: "lines", timeoutMs: 5_000 });
			const answered = Promise.withResolvers<string>();
			const endedByBroker = Promise.withResolvers<void>();
			stale.start(
				line => answered.resolve(line),
				() => endedByBroker.resolve(),
			);
			stale.send(JSON.stringify({ id: "stale", token: "a-token-the-broker-never-read", operation: { op: "ping" } }));
			expect(JSON.parse(await answered.promise)).toEqual({
				id: "stale",
				ok: false,
				error: "Daemon broker authentication failed",
			});
			client.close();
			const shutDown = await Promise.race([broker.then(() => true), Bun.sleep(SHUTDOWN_BOUND_MS).then(() => false)]);
			expect(shutDown, "a refused connection kept the broker after its last client left").toBe(true);
			await endedByBroker.promise;
		} finally {
			stale?.destroy();
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A connection that never sends a request holds the broker only for its first-request window.
	it("stops holding the broker for a connection that sends no request within its first-request window", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-silent-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, {
			onListening: () => listening.resolve(),
			firstRequestTimeoutMs: 300,
		});
		let silent: IpcConnection | undefined;
		try {
			await listening.promise;
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			silent = await IpcConnection.connect(daemonBrokerEndpoint(runtimeDir), { framing: "lines", timeoutMs: 5_000 });
			const closed = Promise.withResolvers<void>();
			silent.start(
				() => {},
				() => closed.resolve(),
			);
			client.close();
			const shutDown = await Promise.race([
				broker.then(() => true),
				Bun.sleep(10 * PAST_IDLE_GRACE_MS).then(() => false),
			]);
			expect(shutDown, "a connection that sent no request kept the broker past its window").toBe(true);
			await closed.promise;
		} finally {
			silent?.destroy();
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// The native listener accepts before IpcServer.listen() resolves. A client that authenticates and
	// leaves in that gap came and went: the first-client window is over, and the broker idles out well
	// before it would have ended.
	it("idles out well before the first-client window when its only client came and went while the endpoint was being bound", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-bind-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const token = (await Bun.file(path.join(runtimeDir, "broker.token")).text()).trim();
		const listen = IpcServer.listen.bind(IpcServer);
		let early = false;
		const spy = spyOn(IpcServer, "listen").mockImplementation(async (endpoint, options, accept) => {
			const server = await listen(endpoint, options, accept);
			const connection = await IpcConnection.connect(endpoint, { framing: "lines", timeoutMs: 5_000 });
			const answered = Promise.withResolvers<string>();
			const closed = Promise.withResolvers<void>();
			connection.start(
				line => answered.resolve(line),
				() => closed.resolve(),
			);
			connection.send(JSON.stringify({ id: "early", token, operation: { op: "ping" } }));
			expect(JSON.parse(await answered.promise)).toMatchObject({ id: "early", ok: true });
			connection.destroy();
			await closed.promise;
			early = true;
			return server;
		});
		try {
			const listening = Promise.withResolvers<void>();
			const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, { onListening: () => listening.resolve() });
			await listening.promise;
			expect(early).toBe(true);
			const shutDown = await Promise.race([broker.then(() => true), Bun.sleep(SHUTDOWN_BOUND_MS).then(() => false)]);
			expect(shutDown, "the first-client window came back after a client had come and gone").toBe(true);
		} finally {
			spy.mockRestore();
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);

	// A refused connection is done: a request pipelined behind the refusal is not read, so it cannot
	// authenticate the connection and end the first-client window for the client still on its way.
	it("reads nothing more from a connection it refused", async () => {
		using tempDir = TempDir.createSync("@omp-launch-idle-refused-");
		const projectDir = path.join(tempDir.path(), "project");
		const runtimeDir = path.join(tempDir.path(), "runtime");
		await fs.mkdir(projectDir);
		const previousTitle = process.title;
		const client = await createDaemonBrokerClient(projectDir, { runtimeDir, idleGraceMs: IDLE_GRACE_MS });
		const token = (await Bun.file(path.join(runtimeDir, "broker.token")).text()).trim();
		const listening = Promise.withResolvers<void>();
		const broker = startBroker(projectDir, runtimeDir, IDLE_GRACE_MS, { onListening: () => listening.resolve() });
		let refused: IpcConnection | undefined;
		try {
			await listening.promise;
			refused = await IpcConnection.connect(daemonBrokerEndpoint(runtimeDir), {
				framing: "lines",
				timeoutMs: 5_000,
			});
			const lines: string[] = [];
			const closed = Promise.withResolvers<void>();
			refused.start(
				line => lines.push(line),
				() => closed.resolve(),
			);
			refused.send(JSON.stringify({ id: "stale", token: "not-the-token", operation: { op: "ping" } }));
			refused.send(JSON.stringify({ id: "after", token, operation: { op: "ping" } }));
			await closed.promise;
			expect(lines.map(line => JSON.parse(line))).toEqual([
				{ id: "stale", ok: false, error: "Daemon broker authentication failed" },
			]);
			const shutDown = await Promise.race([
				broker.then(() => true),
				Bun.sleep(PAST_IDLE_GRACE_MS).then(() => false),
			]);
			expect(shutDown, "a request behind a refusal ended the first-client window").toBe(false);
			expect((await client.request({ op: "ping" })).op).toBe("ping");
			await expectOwnBroker(runtimeDir);
			client.close();
			await broker;
		} finally {
			refused?.destroy();
			client.close();
			process.title = previousTitle;
		}
	}, 30_000);
});
