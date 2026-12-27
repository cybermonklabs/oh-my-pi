// Integration test — real timers are required (ts-no-test-timers exception): an in-process daemon serves real
// connections, and its idle exit and hello window are real timers that fake timers cannot order against socket
// events. Shutdown is observed by awaiting the daemon's own run promise. The tests that need the daemon NOT to exit
// race that promise against a bound several times the idle grace: the daemon they guard against exits within the
// grace, so the bound only decides how long a regression takes to show. The tests that need it to exit race it
// against a bound short of the hold they guard against (the 10 s connect window, or a peer that never leaves), so a
// stall of the box can delay the exit without failing the test, and the defect still fails it.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import * as utils from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonDbPath, daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import {
	DAEMON_HELLO_TIMEOUT_ENV,
	DAEMON_IDLE_EXIT_GRACE_ENV,
	DAEMON_PROTOCOL_VERSION,
	DAEMON_START_TIMEOUT_MS,
	GLOBAL_SCOPE,
	type UnitPolicy,
} from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { DaemonStore } from "../../src/daemon/store";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { shProc } from "../fixtures/daemon-proc-harness";

const IDLE_GRACE_MS = 100;
/** Several idle graces: a daemon that idles out while a client is on its way has exited by then. */
const PAST_IDLE_GRACE_MS = 1_000;
/** Half the connect window: a daemon that idles out has done so by then; one held by the window has not. */
const SHUTDOWN_BOUND_MS = DAEMON_START_TIMEOUT_MS / 2;
const HELLO_WINDOW_MS = 300;
const ENV_KEYS = [DAEMON_IDLE_EXIT_GRACE_ENV, DAEMON_HELLO_TIMEOUT_ENV] as const;

function exitsWithin(daemon: Promise<void>, ms: number): Promise<boolean> {
	return Promise.race([daemon.then(() => true), Bun.sleep(ms).then(() => false)]);
}

function helloLine(token: string): string {
	return JSON.stringify({
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid: process.pid, build: daemonBuildId(), exe: [] },
	});
}

function connectRaw(): Promise<IpcConnection> {
	return IpcConnection.connect(daemonEndpoint(), { framing: "lines", timeoutMs: 5_000 });
}

describe.skipIf(process.platform === "win32")("daemon connect window", () => {
	let harness: IsolatedDaemon;
	let previousEnv: Array<string | undefined>;

	beforeEach(async () => {
		harness = await IsolatedDaemon.create();
		previousEnv = ENV_KEYS.map(key => process.env[key]);
		process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = String(IDLE_GRACE_MS);
		delete process.env[DAEMON_HELLO_TIMEOUT_ENV];
		// Keep the in-process daemon from renaming the test runner's OS thread.
		vi.spyOn(utils, "setProcessName").mockImplementation(() => {});
	});

	afterEach(async () => {
		try {
			await harness.dispose();
		} finally {
			vi.restoreAllMocks();
			ENV_KEYS.forEach((key, index) => {
				const value = previousEnv[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			});
		}
	}, IsolatedDaemon.DISPOSE_TIMEOUT_MS);

	/**
	 * Runs the daemon in this process. `listening` settles once its endpoint is bound; `accepted` lists every
	 * connection it accepted; `onAccept` sees each before the daemon does.
	 */
	function startDaemon(onAccept?: (connection: IpcConnection) => void) {
		const listen = IpcServer.listen.bind(IpcServer);
		const listening = Promise.withResolvers<void>();
		const accepted: IpcConnection[] = [];
		vi.spyOn(IpcServer, "listen").mockImplementation(async (endpoint, options, accept) => {
			const server = await listen(endpoint, options, connection => {
				accepted.push(connection);
				onAccept?.(connection);
				accept(connection);
			});
			listening.resolve();
			return server;
		});
		return { daemon: startDaemonFromEnvironment(), listening: listening.promise, accepted };
	}

	// The client that starts the daemon gives it the client's whole connect window to start listening and keeps
	// dialling until then, but spawns only once. A daemon that idles out before that client reaches it leaves the
	// client dialling a removed socket until its window ends ("did not answer ... within 10s").
	it("serves a client that reaches it after the idle grace, within a starting client's connect window", async () => {
		const { daemon, listening } = startDaemon();
		await listening;
		// The client is slow to arrive, as one on a loaded host is: several idle graces pass first.
		expect(await exitsWithin(daemon, PAST_IDLE_GRACE_MS), "the daemon exited before its first client arrived").toBe(
			false,
		);
		const client = await probeDaemon();
		expect(client, "no daemon answered the client").toBeDefined();
		expect((await client!.request({ op: "ping" })).pid).toBe(process.pid);
		client!.close();
		await daemon;
	}, 30_000);

	// Startup's unit recovery can report liveness before the daemon listens: a stored unit whose process is gone is
	// reaped then. That report must not start the ordinary idle grace ahead of the starting client's connect window.
	it("serves a client that reaches it after the idle grace when startup recovered a unit whose process is gone", async () => {
		const gone = Bun.spawn(["true"], { stdio: ["ignore", "ignore", "ignore"] });
		await gone.exited;
		const policy: UnitPolicy = { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };
		const identity = { id: "recovered", kind: "proc", scope: GLOBAL_SCOPE, key: "recovered", label: "recovered" };
		const store = DaemonStore.open(daemonDbPath());
		try {
			store.saveUnit({
				...identity,
				policy,
				proc: shProc("exit 0", harness.dir),
				pid: gone.pid,
				outputOffset: 0,
				completion: { capable: false },
				pendingCompletions: [],
				snapshot: {
					...identity,
					policy,
					generation: "recovered",
					state: "running",
					pids: [gone.pid],
					createdAt: 1,
					startedAt: 1,
					restartCount: 0,
					outputBytes: 0,
					leases: 0,
					supervised: true,
				},
			});
		} finally {
			store.close();
		}
		const { daemon, listening } = startDaemon();
		await listening;
		expect(await exitsWithin(daemon, PAST_IDLE_GRACE_MS), "the daemon exited before its first client arrived").toBe(
			false,
		);
		const client = (await probeDaemon())!;
		try {
			// The recovery ran: the unit whose process was gone was reaped at startup.
			expect((await client.request({ op: "describe", unit: "recovered" })).unit.state).toBe("exited");
		} finally {
			client.close();
		}
		await daemon;
	}, 30_000);

	// A client whose connection the daemon has accepted is connecting, whether or not its hello has been read yet:
	// an idle check that counts only clients that said hello drops it.
	it("keeps a connection it accepted before the connection's hello when its last client leaves", async () => {
		const { daemon, listening } = startDaemon();
		await listening;
		const client = (await probeDaemon())!;
		expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
		const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
		const connecting = await connectRaw();
		try {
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
			expect(dropped, "the daemon dropped a connection it accepted once its last client left").toBe(false);
			connecting.send(helloLine(token));
			expect(JSON.parse(await answer.promise)).toMatchObject({
				v: DAEMON_PROTOCOL_VERSION,
				daemon: { pid: process.pid },
			});
		} finally {
			connecting.destroy();
		}
		await daemon;
	}, 30_000);

	// A connection that closes without a hello (an endpoint probe) is no client that came and went: the client that
	// started the daemon may still be on its way.
	it("keeps its connect window across a connection that closes without a hello", async () => {
		const { daemon, listening } = startDaemon();
		await listening;
		const probe = await connectRaw();
		const probeClosed = Promise.withResolvers<void>();
		probe.start(
			() => {},
			() => probeClosed.resolve(),
		);
		probe.destroy();
		await probeClosed.promise;
		expect(await exitsWithin(daemon, PAST_IDLE_GRACE_MS), "a probe cut the connect window to the idle grace").toBe(
			false,
		);
		const client = (await probeDaemon())!;
		expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
		client.close();
		await daemon;
	}, 30_000);

	// A connection with another token (as from a client whose token file was replaced under a running daemon) is
	// refused. It must not keep the daemon for as long as its peer keeps it open: the daemon ends it. The peer here
	// is a raw connection that never closes on its own, as a production client, which closes a refused connection
	// itself, would not show.
	it("ends a connection whose hello fails authentication, and idles out without it", async () => {
		const { daemon, listening } = startDaemon();
		await listening;
		const client = (await probeDaemon())!;
		expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
		const stale = await connectRaw();
		try {
			const answered = Promise.withResolvers<string>();
			const endedByDaemon = Promise.withResolvers<void>();
			stale.start(
				line => answered.resolve(line),
				() => endedByDaemon.resolve(),
			);
			stale.send(helloLine("a-token-the-daemon-never-read"));
			expect(JSON.parse(await answered.promise)).toEqual({ error: "Daemon authentication failed" });
			client.close();
			expect(
				await exitsWithin(daemon, SHUTDOWN_BOUND_MS),
				"a refused connection kept the daemon after its last client left",
			).toBe(true);
			await endedByDaemon.promise;
		} finally {
			stale.destroy();
		}
	}, 30_000);

	// A connection that never says hello holds the daemon only for its hello window.
	it("stops holding the daemon for a connection that sends no hello within its hello window", async () => {
		process.env[DAEMON_HELLO_TIMEOUT_ENV] = String(HELLO_WINDOW_MS);
		const { daemon, listening } = startDaemon();
		await listening;
		const client = (await probeDaemon())!;
		expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
		const silent = await connectRaw();
		try {
			const closed = Promise.withResolvers<void>();
			silent.start(
				() => {},
				() => closed.resolve(),
			);
			client.close();
			expect(
				await exitsWithin(daemon, 10 * PAST_IDLE_GRACE_MS),
				"a connection that sent no hello kept the daemon past its window",
			).toBe(true);
			await closed.promise;
		} finally {
			silent.destroy();
		}
	}, 30_000);

	// The window closes only connections that have not said hello: a welcomed connection, one a caller cached and
	// may use much later, keeps serving.
	it("serves later requests on a welcomed connection after its hello window has passed", async () => {
		process.env[DAEMON_HELLO_TIMEOUT_ENV] = String(HELLO_WINDOW_MS);
		const { daemon, listening, accepted } = startDaemon();
		await listening;
		const client = (await probeDaemon())!;
		try {
			expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
			await Bun.sleep(HELLO_WINDOW_MS + 300);
			expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
			expect(accepted.length, "the client needed a new connection after the hello window").toBe(1);
		} finally {
			client.close();
		}
		await daemon;
	}, 30_000);

	// The native listener accepts before IpcServer.listen() resolves. A client that says hello and leaves in that
	// gap came and went: the connect window is over, and the daemon idles out well before it would have ended.
	it("idles out well before the connect window when its only client came and went while the endpoint was being bound", async () => {
		const listen = IpcServer.listen.bind(IpcServer);
		let early = false;
		vi.spyOn(IpcServer, "listen").mockImplementation(async (endpoint, options, accept) => {
			// The daemon's own close callback, so the daemon has seen the early client leave before the bind returns.
			const seenClosed = Promise.withResolvers<void>();
			const server = await listen(endpoint, options, connection => {
				const start = connection.start.bind(connection);
				connection.start = (onLine, onClose) =>
					start(onLine, reason => {
						onClose(reason);
						seenClosed.resolve();
					});
				accept(connection);
			});
			const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
			const connection = await connectRaw();
			const answered = Promise.withResolvers<string>();
			connection.start(
				line => answered.resolve(line),
				() => {},
			);
			connection.send(helloLine(token));
			expect(JSON.parse(await answered.promise)).toMatchObject({ daemon: { pid: process.pid } });
			connection.destroy();
			await seenClosed.promise;
			early = true;
			return server;
		});
		const daemon = startDaemonFromEnvironment();
		expect(
			await exitsWithin(daemon, SHUTDOWN_BOUND_MS),
			"the connect window came back after a client had come and gone",
		).toBe(true);
		expect(early).toBe(true);
	}, 30_000);

	// A refused connection is done: a hello pipelined behind the refusal is not read, so it cannot authenticate the
	// connection and end the connect window for the client still on its way.
	it("reads nothing more from a connection it refused", async () => {
		const { daemon, listening } = startDaemon();
		await listening;
		const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
		const refused = await connectRaw();
		try {
			const lines: string[] = [];
			const closed = Promise.withResolvers<void>();
			refused.start(
				line => lines.push(line),
				() => closed.resolve(),
			);
			refused.send(helloLine("not-the-token"));
			refused.send(helloLine(token));
			await closed.promise;
			expect(lines.map(line => JSON.parse(line))).toEqual([{ error: "Daemon authentication failed" }]);
		} finally {
			refused.destroy();
		}
		expect(await exitsWithin(daemon, PAST_IDLE_GRACE_MS), "a hello behind a refusal ended the connect window").toBe(
			false,
		);
		const client = (await probeDaemon())!;
		expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
		client.close();
		await daemon;
	}, 30_000);

	// A daemon that reads a connection only after its hello window has passed (a stall between accepting and
	// reading) closes that connection with the client's hello unread. The client dials again instead of failing.
	it("serves a client whose first hello the daemon read only after its hello window closed the connection", async () => {
		process.env[DAEMON_HELLO_TIMEOUT_ENV] = String(HELLO_WINDOW_MS);
		let delayed = false;
		const { daemon, listening, accepted } = startDaemon(connection => {
			if (delayed) return;
			delayed = true;
			const start = connection.start.bind(connection);
			connection.start = (onLine, onClose) =>
				start(line => {
					setTimeout(() => onLine(line), HELLO_WINDOW_MS + 200);
				}, onClose);
		});
		await listening;
		// Nothing may be started: the daemon listens throughout.
		const spawn = vi.spyOn(Bun, "spawn").mockImplementation((() => {
			throw new Error("the client started a daemon while one listened");
		}) as unknown as typeof Bun.spawn);
		const client = await daemonClient("startup-only");
		try {
			expect((await client.request({ op: "ping" })).pid).toBe(process.pid);
			expect(delayed).toBe(true);
			expect(accepted.length).toBeGreaterThan(1);
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			client.close();
		}
		await daemon;
	}, 30_000);
});
