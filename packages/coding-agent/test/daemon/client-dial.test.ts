// Integration test — real timers are required (ts-no-test-timers exception): the client dials real native
// listeners standing in for the daemon, and the races it guards are between the client's own connect window, its
// answer waits and real socket events, which fake timers cannot order. Daemon starts are mocked; every listener is
// local to the test's isolated runtime dir.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import * as daemonLaunch from "../../src/daemon/launch";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, DAEMON_START_TIMEOUT_MS } from "../../src/daemon/protocol";
import * as startFailure from "../../src/daemon/start-failure";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

/** Longer than any single wait of a client that dials again after 1 s, 2 s, 4 s without an answer. */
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

function failureMessage(failure: unknown): string {
	return failure instanceof Error ? failure.message : String(failure);
}

function welcomeLine(): string {
	return JSON.stringify({
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: 1 },
		caps: {},
	});
}

/** Answer a client's request line as a daemon answers a ping. */
function answer(connection: IpcConnection, line: string): void {
	const request: unknown = JSON.parse(line);
	const id = isRecord(request) && typeof request.id === "string" ? request.id : "unknown";
	connection.send(JSON.stringify({ id, ok: true, result: { pid: process.pid, build: daemonBuildId() } }));
}

/** A daemon stand-in that welcomes every hello and answers every request at once. */
function serveAll(): Promise<IpcServer> {
	return IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		let welcomed = false;
		connection.start(
			line => {
				if (welcomed) return answer(connection, line);
				welcomed = true;
				connection.send(welcomeLine());
			},
			() => {},
		);
	});
}

/** A listener that takes every connection and never answers it. */
function holdAll(onAccept?: (connection: IpcConnection) => void): Promise<IpcServer> {
	return IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		connection.start(
			() => {},
			() => {},
		);
		onAccept?.(connection);
	});
}

/** A ping through a one-off client, reduced to "ping" or the failure's message. */
function pingOnce(): Promise<string> {
	return daemonClient("startup-only").then(
		client =>
			client.request({ op: "ping" }).then(
				() => {
					client.close();
					return "ping";
				},
				(failure: unknown) => {
					client.close();
					return failureMessage(failure);
				},
			),
		failureMessage,
	);
}

/** The daemon starts the client makes, mocked: each is counted and starts nothing. */
function mockStarts(onStart?: () => void): { count: number } {
	const starts = { count: 0 };
	vi.spyOn(Bun, "spawn").mockImplementation((() => {
		starts.count++;
		onStart?.();
		return { unref() {} };
	}) as unknown as typeof Bun.spawn);
	return starts;
}

/**
 * A stand-in that holds the first hello until `welcome()` answers it and serves every later line at once, under a
 * dial mock that lets only the first dial reach it: every later dial finds nothing listening, so the client runs
 * its launch checks. `welcome()` settles once the client has taken the welcome in.
 */
async function welcomeOnDemand(): Promise<{ server: IpcServer; welcome: () => Promise<void> }> {
	const firstHello = Promise.withResolvers<IpcConnection>();
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		let first = true;
		connection.start(
			line => {
				if (!first) return answer(connection, line);
				first = false;
				firstHello.resolve(connection);
			},
			() => {},
		);
	});
	const connect = IpcConnection.connect.bind(IpcConnection);
	const read = Promise.withResolvers<void>();
	let dials = 0;
	vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
		if (++dials > 1) throw new Error("No such file or directory (os error 2)");
		const connection = await connect(target, options);
		const start = connection.start.bind(connection);
		connection.start = (onLine, onClose) =>
			start(line => {
				onLine(line);
				read.resolve();
			}, onClose);
		return connection;
	});
	return {
		server,
		welcome: async () => {
			(await firstHello.promise).send(welcomeLine());
			await read.promise;
			// The client's hello settles from the line in a later microtask.
			await nextTurn();
		},
	};
}

describe.skipIf(process.platform === "win32")("daemon client dialling", () => {
	let harness: IsolatedDaemon;
	const listeners: IpcServer[] = [];

	beforeEach(async () => {
		harness = await IsolatedDaemon.create();
	});

	afterEach(async () => {
		try {
			await closeDaemonClient();
			for (const listener of listeners.splice(0)) await listener.close().catch(() => undefined);
			await harness.dispose();
		} finally {
			vi.restoreAllMocks();
		}
	}, IsolatedDaemon.DISPOSE_TIMEOUT_MS);

	// A listener that takes the client's connection and never answers its hello (a wedged daemon, or one whose
	// endpoint another took over) must not hold the client's whole connect window: the client also dials again and
	// takes the daemon that answers.
	it("takes a daemon that answers while a connection it reached never answers its hello", async () => {
		const held = Promise.withResolvers<void>();
		const heldClosed = Promise.withResolvers<void>();
		const wedged = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
			connection.start(
				() => {},
				() => heldClosed.resolve(),
			);
			held.resolve();
		});
		mockStarts();
		const answered = pingOnce();
		await held.promise;
		// The wedged listener's endpoint goes; the connection it took stays open, unanswered.
		await wedged.close();
		listeners.push(await serveAll());
		expect(await answered).toBe("ping");
		const closed = await Promise.race([heldClosed.promise.then(() => true), Bun.sleep(2_000).then(() => false)]);
		expect(closed, "the client kept the unanswered connection").toBe(true);
	}, 30_000);

	// A daemon slow to answer every connection's hello (4.5 s here) still answers inside the client's connect
	// window: the client takes that answer, even with later dials open beside it.
	it("takes a slow daemon's answer that comes inside the connect window", async () => {
		let accepted = 0;
		listeners.push(
			await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				accepted++;
				let welcomed = false;
				connection.start(
					line => {
						if (welcomed) return answer(connection, line);
						welcomed = true;
						setTimeout(() => connection.send(welcomeLine()), SLOW_FIRST_ANSWER_MS);
					},
					() => {},
				);
			}),
		);
		mockStarts();
		expect(await pingOnce()).toBe("ping");
		expect(accepted, "the client opened a connection for every second it waited").toBeLessThanOrEqual(4);
	}, 30_000);

	// Closing the client ends its connect at once, whatever the connect is waiting for, and nothing of that connect
	// dials, starts a daemon or holds a connection afterwards.
	describe("closing during a connect", () => {
		function watchDials(gate?: Promise<IpcConnection>): { dials: number; starts: number; dialled: Promise<void> } {
			const connect = IpcConnection.connect.bind(IpcConnection);
			const dialled = Promise.withResolvers<void>();
			const watched = { dials: 0, starts: 0, dialled: dialled.promise };
			vi.spyOn(IpcConnection, "connect").mockImplementation((endpoint, options) => {
				watched.dials++;
				dialled.resolve();
				return gate ?? connect(endpoint, options);
			});
			vi.spyOn(Bun, "spawn").mockImplementation((() => {
				watched.starts++;
				return { unref() {} };
			}) as unknown as typeof Bun.spawn);
			return watched;
		}

		async function expectCloseEnds(
			connecting: Promise<string>,
			counts: { dials: number; starts: number },
		): Promise<void> {
			const closedAt = performance.now();
			await closeDaemonClient();
			expect(await connecting).toBe("Daemon client is closed");
			expect(performance.now() - closedAt, "the connect outlived the client's close").toBeLessThan(500);
			// The connect rejects only once it has stopped: nothing it does comes later.
			const atClose = { dials: counts.dials, starts: counts.starts };
			await nextTurn();
			expect(
				{ dials: counts.dials, starts: counts.starts },
				"the connect dialled or started a daemon after the client closed",
			).toEqual(atClose);
		}

		function connectShared(): Promise<string> {
			return daemonClient().then(() => "connected", failureMessage);
		}

		it("while it reads the token", async () => {
			// A FIFO in the token's place: reading it waits for a writer.
			const token = daemonTokenPath();
			expect(Bun.spawnSync(["mkfifo", token]).exitCode).toBe(0);
			const watched = watchDials();
			try {
				await expectCloseEnds(connectShared(), watched);
				expect(watched.dials).toBe(0);
			} finally {
				// Let the read waiting on the FIFO finish, then take the FIFO away from the harness's probe.
				await fs.writeFile(token, "unblock");
				await fs.rm(token);
			}
		}, 30_000);

		// The dial completes only after the close, with a real connection: the client closes it.
		it("while it dials", async () => {
			const lateClosed = Promise.withResolvers<void>();
			const sink = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				connection.start(
					() => {},
					() => lateClosed.resolve(),
				);
			});
			listeners.push(sink);
			const connect = IpcConnection.connect.bind(IpcConnection);
			const gate = Promise.withResolvers<IpcConnection>();
			const watched = watchDials(gate.promise);
			const connecting = connectShared();
			await watched.dialled;
			await expectCloseEnds(connecting, watched);
			gate.resolve(await connect(daemonEndpoint(), { framing: "lines", timeoutMs: 5_000 }));
			await lateClosed.promise;
		}, 30_000);

		it("while it waits to dial again", async () => {
			const watched = watchDials();
			// Nothing listens: the first dial fails, the client starts a daemon and waits to dial again.
			const connecting = connectShared();
			const until = performance.now() + 10_000;
			while (watched.starts === 0 && performance.now() < until) await nextTurn();
			expect(watched.starts).toBe(1);
			await expectCloseEnds(connecting, watched);
		}, 30_000);

		it("while its hello is unanswered", async () => {
			const held = Promise.withResolvers<void>();
			const heldClosed = Promise.withResolvers<void>();
			const wedged = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				connection.start(
					() => {},
					() => heldClosed.resolve(),
				);
				held.resolve();
			});
			const watched = watchDials();
			const connecting = connectShared();
			await held.promise;
			// No listener from here on: a dial that went on would fail and start daemons.
			await wedged.close();
			await expectCloseEnds(connecting, watched);
			await heldClosed.promise;
		}, 30_000);
	});

	// A client that keeps reconnecting (it holds completion sinks) backs off between attempts while they keep
	// failing, also when the daemon welcomes the connection but the request on it then fails: only a request the
	// daemon serves shows the connection works. The delays are read where the client schedules them, so neither a
	// stall nor a late accept can make them look right.
	describe("reconnecting while attempts keep failing", () => {
		async function reconnectDelays(
			serve: (connection: IpcConnection, line: string, count: number, index: number) => void,
		): Promise<number[]> {
			const delays: number[] = [];
			const enough = Promise.withResolvers<void>();
			const setTimer = globalThis.setTimeout;
			vi.spyOn(globalThis, "setTimeout").mockImplementation(((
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
			mockStarts();
			let accepted = 0;
			listeners.push(
				await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
					const index = ++accepted;
					let count = 0;
					connection.start(
						line => serve(connection, line, ++count, index),
						() => {},
					);
				}),
			);
			const client = await daemonClient();
			client.onCompletion("owner", () => {});
			const timedOut = Bun.sleep(15_000).then(() => "timed out");
			expect(await Promise.race([enough.promise.then(() => "reconnected"), timedOut])).toBe("reconnected");
			return delays;
		}

		// Each delay doubles from 50 ms and stays at the 2 s cap.
		const BACKOFF = [50, 100, 200, 400, 800, 1_600, 2_000, 2_000];

		it("when the daemon refuses the client", async () => {
			expect(
				await reconnectDelays((connection, line, count, index) => {
					if (index > 1) {
						connection.send(JSON.stringify({ error: "Daemon authentication failed" }));
						connection.end();
						return;
					}
					// The first connection serves the client's subscription, then goes.
					if (count === 1) return void connection.send(welcomeLine());
					answer(connection, line);
					connection.end();
				}),
			).toEqual(BACKOFF);
		}, 30_000);

		it("when the daemon welcomes the client and drops the request", async () => {
			expect(
				await reconnectDelays((connection, _line, count) => {
					if (count === 1) connection.send(welcomeLine());
					else connection.destroy();
				}),
			).toEqual(BACKOFF);
		}, 30_000);
	});

	// A client whose connect window runs out while nothing answers starts no daemon it then does not dial: every
	// start is followed by a dial. Staged so a start is due when the window ends: a listener takes the first dial and
	// goes, starts follow while nothing listens, and a listener that never answers takes a dial whose wait for an
	// answer runs to the end of the window. Timers run on whole milliseconds and can fire before performance.now()
	// reaches their time: here every timer fires 10 ms early, so a window that ends on a timer's word, not on the
	// clock's, ends early.
	it("starts no daemon after its last dial when nothing ever answers", async () => {
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dials: number[] = [];
		const starts: number[] = [];
		vi.spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			dials.push(performance.now());
			return connect(target, options);
		});
		mockStarts(() => starts.push(performance.now()));
		const setTimer = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			ms?: number,
			...args: unknown[]
		) => setTimer(callback, typeof ms === "number" && ms >= 20 ? ms - 10 : ms, ...args)) as typeof setTimeout);
		const held: IpcConnection[] = [];
		const firstTaken = Promise.withResolvers<void>();
		let lateAccepted = 0;
		const first = await holdAll(connection => {
			held.push(connection);
			firstTaken.resolve();
		});
		try {
			const error = pingOnce();
			await firstTaken.promise;
			const startedAt = performance.now();
			await first.close();
			// 8.5 s into the 10 s window: the next dial waits up to 2 s for an answer, past the window's end.
			await Bun.sleep(8_500 - (performance.now() - startedAt));
			listeners.push(
				await holdAll(connection => {
					held.push(connection);
					lateAccepted++;
				}),
			);
			expect(await error).toContain("did not answer");
			// The staging holds: the dial whose answer wait runs to the window's end reached the late listener.
			expect(lateAccepted, "no dial reached the listener that never answers").toBeGreaterThan(0);
			expect(starts.length).toBeGreaterThan(0);
			expect(starts.at(-1)!, "the client started a daemon after its last dial").toBeLessThan(dials.at(-1)!);
			// The window starts no later than the first dial; a start in its last retry wait (50 ms) has no time
			// left for the dial it is for.
			expect(starts.at(-1)!, "the client started a daemon with no time left to dial it").toBeLessThan(
				dials[0]! + DAEMON_START_TIMEOUT_MS - 50,
			);
		} finally {
			for (const connection of held) connection.destroy();
		}
	}, 30_000);

	// While nothing listens the client dials and starts daemons only inside its 10 s window.
	it("dials and starts daemons only inside its connect window", async () => {
		const connect = IpcConnection.connect.bind(IpcConnection);
		const dials: number[] = [];
		const starts: number[] = [];
		vi.spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			dials.push(performance.now());
			return connect(target, options);
		});
		mockStarts(() => starts.push(performance.now()));
		expect(await pingOnce()).toContain("did not answer");
		// The window starts no later than the first dial.
		const windowEnd = dials[0]! + DAEMON_START_TIMEOUT_MS;
		expect(dials.at(-1)!, "the client dialled after its window ended").toBeLessThan(windowEnd);
		expect(starts.at(-1)!, "the client started a daemon after its window ended").toBeLessThan(windowEnd);
	}, 30_000);

	// A close that lands after the daemon welcomed the client but before the client took the connection leaves
	// nothing behind: the caller's request is never sent, and the connection is closed. The close is tried at each
	// microtask depth after the welcome is delivered, so it lands in every gap.
	it("sends nothing and keeps no connection when it is closed while it takes a welcomed connection", async () => {
		listeners.push(await serveAll());
		const connect = IpcConnection.connect.bind(IpcConnection);
		let closeAfterWelcome: (() => void) | undefined;
		let closed = false;
		let sentAfterClose = 0;
		const dialled: IpcConnection[] = [];
		vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const connection = await connect(target, options);
			dialled.push(connection);
			const start = connection.start.bind(connection);
			const send = connection.send.bind(connection);
			let welcomed = false;
			connection.start = (onLine, onClose) =>
				start(line => {
					onLine(line);
					if (welcomed) return;
					welcomed = true;
					closeAfterWelcome?.();
				}, onClose);
			connection.send = frame => {
				if (closed) sentAfterClose++;
				return send(frame);
			};
			return connection;
		});
		for (let depth = 0; depth <= 30; depth++) {
			closed = false;
			closeAfterWelcome = () =>
				atMicrotaskDepth(depth, () => {
					closed = true;
					void closeDaemonClient();
				});
			await daemonClient()
				.then(client => client.request({ op: "ping" }))
				.catch(() => undefined);
			await nextTurn();
			expect(sentAfterClose, `a request went out after a close at microtask depth ${depth}`).toBe(0);
			expect(
				dialled.every(connection => connection.closed),
				`a connection stayed open after a close at microtask depth ${depth}`,
			).toBe(true);
		}
	}, 30_000);

	// A connection that was welcomed and then closed before the client took it is no connection: the client takes
	// the live one it dialled beside it instead.
	it("takes a live connection over one that was welcomed and then closed", async () => {
		// The first connection's hello is welcomed only when the client is dialling again, and the connection then
		// ends; every later connection is served at once.
		let firstHeld: IpcConnection | undefined;
		const firstHello = Promise.withResolvers<void>();
		let accepted = 0;
		listeners.push(
			await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				const index = ++accepted;
				let welcomed = false;
				connection.start(
					line => {
						if (index === 1 && !firstHeld) {
							firstHeld = connection;
							firstHello.resolve();
							return;
						}
						if (welcomed) return answer(connection, line);
						welcomed = true;
						connection.send(welcomeLine());
					},
					() => {},
				);
			}),
		);
		const connect = IpcConnection.connect.bind(IpcConnection);
		const firstClosedAtClient = Promise.withResolvers<void>();
		let dials = 0;
		vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const dial = ++dials;
			if (dial === 2) {
				// While this dial is out: welcome the first connection, end it, and let the client see both.
				await firstHello.promise;
				firstHeld!.send(welcomeLine());
				firstHeld!.end();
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
		mockStarts();
		expect(await pingOnce()).toBe("ping");
		expect(accepted).toBe(2);
	}, 30_000);

	// Native IPC marks a socket closed before it runs the socket's close callback, so a welcomed connection can be
	// dead by the time the client takes one. The client takes only a connection that is open as it takes it: while
	// another of its connections is still open, a dead one never becomes the client's. The death is tried at each
	// microtask depth after the welcome is delivered, so it lands in every gap before the client takes a connection.
	it("never takes a welcomed connection that died before it was taken while another is open", async () => {
		// Holds the hello of each iteration's first two connections until the test answers it, and welcomes any later
		// one (the client dialling again after it took the connection the test then killed) at once; serves every
		// later request at once.
		let hellos: IpcConnection[] = [];
		let bothHeld = Promise.withResolvers<void>();
		listeners.push(
			await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				let first = true;
				connection.start(
					line => {
						if (!first) return answer(connection, line);
						first = false;
						if (hellos.length === 2) return void connection.send(welcomeLine());
						hellos.push(connection);
						if (hellos.length === 2) bothHeld.resolve();
					},
					() => {},
				);
			}),
		);
		const connect = IpcConnection.connect.bind(IpcConnection);
		let dialled: IpcConnection[] = [];
		let afterFirstWelcome: (() => void) | undefined;
		vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const connection = await connect(target, options);
			if (dialled.push(connection) === 1) {
				const start = connection.start.bind(connection);
				let welcomed = false;
				connection.start = (onLine, onClose) =>
					start(line => {
						onLine(line);
						if (welcomed) return;
						welcomed = true;
						afterFirstWelcome?.();
					}, onClose);
			}
			return connection;
		});
		mockStarts();
		let deathsBeforeTake = 0;
		for (let depth = 0; depth <= 12; depth++) {
			hellos = [];
			bothHeld = Promise.withResolvers<void>();
			dialled = [];
			let secondOpenAtDeath = false;
			afterFirstWelcome = () =>
				atMicrotaskDepth(depth, () => {
					secondOpenAtDeath = !dialled[1]!.closed;
					dialled[0]!.destroy();
					hellos[1]!.send(welcomeLine());
				});
			const outcome = pingOnce();
			await bothHeld.promise;
			hellos[0]!.send(welcomeLine());
			const result = await outcome;
			if (secondOpenAtDeath) {
				deathsBeforeTake++;
				expect(result, `took a connection that died at microtask depth ${depth}`).toBe("ping");
				// A dead connection taken would have sent the ping's connect out on a third connection.
				expect(dialled.length, `took a connection that died at microtask depth ${depth}`).toBe(2);
			}
		}
		// The sweep reached the gap: some deaths came while the client still had a choice.
		expect(deathsBeforeTake).toBeGreaterThan(0);
	}, 60_000);

	// A close that lands after a dial completes but before the client says hello on the new connection sends
	// nothing on it, and closes it. The close is tried at each microtask depth after the dial completes.
	it("sends no hello on a connection whose dial completed just before the client closed", async () => {
		listeners.push(await holdAll());
		const connect = IpcConnection.connect.bind(IpcConnection);
		let closeAfterDial: (() => void) | undefined;
		let closed = false;
		let sentAfterClose = 0;
		const dialled: IpcConnection[] = [];
		vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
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
		for (let depth = 0; depth <= 10; depth++) {
			closed = false;
			closeAfterDial = () =>
				atMicrotaskDepth(depth, () => {
					closed = true;
					void closeDaemonClient();
				});
			expect(await daemonClient().then(() => "connected", failureMessage)).toBe("Daemon client is closed");
			await nextTurn();
			expect(sentAfterClose, `a hello went out after a close at microtask depth ${depth}`).toBe(0);
			expect(
				dialled.every(connection => connection.closed),
				`a connection stayed open after a close at microtask depth ${depth}`,
			).toBe(true);
		}
	}, 30_000);

	// The stall policy at the deadline, on a clock the test controls: a stall can carry the client past its window
	// after a daemon start. The client then dials nothing more and fails, naming the daemon it could not reach.
	it("dials nothing more after a start that a stall carried past its window, and fails naming the daemon", async () => {
		const clock = performance.now.bind(performance);
		let offset = 0;
		vi.spyOn(performance, "now").mockImplementation(() => clock() + offset);
		const events: string[] = [];
		const connect = IpcConnection.connect.bind(IpcConnection);
		vi.spyOn(IpcConnection, "connect").mockImplementation((target, options) => {
			events.push("dial");
			return connect(target, options);
		});
		// The start stalls the client past its 10 s window.
		mockStarts(() => {
			events.push("start");
			offset += DAEMON_START_TIMEOUT_MS + 100;
		});
		const result = await pingOnce();
		expect(result).toContain("did not answer");
		expect(result).toContain(startFailure.daemonAddress());
		expect(events).toEqual(["dial", "start"]);
	}, 30_000);

	// A refusal and a welcome on two connections both settle while the client dials again: the client takes the
	// connection that was welcomed. A daemon that serves the caller wins over another's refusal.
	it("takes a welcomed connection over a refusal that settled in the same wait", async () => {
		// Holds each connection's hello until the test answers it; serves every later request at once.
		const hellos: IpcConnection[] = [];
		const twoHeld = Promise.withResolvers<void>();
		listeners.push(
			await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				let first = true;
				connection.start(
					line => {
						if (!first) return answer(connection, line);
						first = false;
						hellos.push(connection);
						if (hellos.length === 2) twoHeld.resolve();
					},
					() => {},
				);
			}),
		);
		// The third dial waits until both earlier connections have settled at the client.
		const connect = IpcConnection.connect.bind(IpcConnection);
		const thirdDial = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let settledAtClient = 0;
		const bothSettled = Promise.withResolvers<void>();
		let dials = 0;
		vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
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
		mockStarts();
		try {
			const outcome = pingOnce();
			await twoHeld.promise;
			await thirdDial.promise;
			hellos[0]!.send(welcomeLine());
			hellos[1]!.send(JSON.stringify({ error: "Daemon authentication failed" }));
			await bothSettled.promise;
			release.resolve();
			expect(await outcome).toBe("ping");
		} finally {
			release.resolve();
		}
	}, 30_000);

	// A welcome that reached the client while it dialled again is read before anything else follows a failed dial:
	// the client takes that connection and starts no daemon.
	it("takes a connection that was welcomed during a failed dial instead of starting a daemon", async () => {
		// Holds the first hello until the test answers it; serves every later line at once.
		const firstHello = Promise.withResolvers<IpcConnection>();
		let held = false;
		listeners.push(
			await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
				let first = true;
				connection.start(
					line => {
						if (!first) return answer(connection, line);
						first = false;
						if (held) return void connection.send(welcomeLine());
						held = true;
						firstHello.resolve(connection);
					},
					() => {},
				);
			}),
		);
		// The second dial fails, but only once the first connection's welcome has reached the client.
		const connect = IpcConnection.connect.bind(IpcConnection);
		const welcomedAtClient = Promise.withResolvers<void>();
		let dials = 0;
		vi.spyOn(IpcConnection, "connect").mockImplementation(async (target, options) => {
			const dial = ++dials;
			if (dial === 2) {
				(await firstHello.promise).send(welcomeLine());
				await welcomedAtClient.promise;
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
						welcomedAtClient.resolve();
					}, onClose);
			}
			return connection;
		});
		let starts = 0;
		vi.spyOn(Bun, "spawn").mockImplementation((() => {
			starts++;
			throw new Error("daemon start refused");
		}) as unknown as typeof Bun.spawn);
		expect(await pingOnce()).toBe("ping");
		expect(starts, "the client started a daemon while a connection had been welcomed").toBe(0);
	}, 30_000);

	// The launch checks (the start-failure record, a live handover, the launch claim) take time. A welcome that
	// lands during them is taken: it wins over a recorded start failure, and no daemon is started beside it.
	it("takes a connection welcomed while it read the start-failure record, over the failure recorded", async () => {
		const { server, welcome } = await welcomeOnDemand();
		listeners.push(server);
		vi.spyOn(startFailure, "readStartFailure").mockImplementation(async () => {
			await welcome();
			const now = Date.now();
			return {
				address: startFailure.daemonAddress(),
				message: "the daemon could not start",
				firstAt: now,
				lastAt: now,
				attempts: 1,
			};
		});
		const starts = mockStarts();
		expect(await pingOnce()).toBe("ping");
		expect(starts.count, "the client started a daemon while a connection had been welcomed").toBe(0);
	}, 30_000);

	it("starts no daemon for a launch claim it won while a connection was welcomed", async () => {
		const { server, welcome } = await welcomeOnDemand();
		listeners.push(server);
		vi.spyOn(daemonLaunch, "claimDaemonLaunch").mockImplementation(async () => {
			await welcome();
			return true;
		});
		const starts = mockStarts();
		expect(await pingOnce()).toBe("ping");
		expect(starts.count, "the client started a daemon while a connection had been welcomed").toBe(0);
	}, 30_000);

	// A launch check that stalls (here the launch claim) can carry the client past its connect window. The client
	// then starts no daemon it has no time left to dial.
	it("starts no daemon when its launch checks carry it past its connect window", async () => {
		const clock = performance.now.bind(performance);
		let offset = 0;
		vi.spyOn(performance, "now").mockImplementation(() => clock() + offset);
		// Nothing listens. The claim stalls the client past its 10 s window, and grants the start.
		vi.spyOn(daemonLaunch, "claimDaemonLaunch").mockImplementation(async () => {
			offset += DAEMON_START_TIMEOUT_MS + 100;
			return true;
		});
		const starts = mockStarts();
		expect(await pingOnce()).toContain("did not answer");
		expect(starts.count, "the client started a daemon it had no time left to dial").toBe(0);
	}, 30_000);

	// A daemon on its way out refuses new clients ("Daemon is shutting down") and goes away. The client dials again,
	// starts a daemon once nothing listens, and reaches that successor.
	it("reaches a successor after the daemon it dialled refused it while shutting down", async () => {
		let refusals = 0;
		let closing: Promise<void> | undefined;
		const dying: IpcServer = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
			connection.start(
				() => {
					refusals++;
					connection.send(JSON.stringify({ error: "Daemon is shutting down" }));
					connection.end();
					closing ??= dying.close();
				},
				() => {},
			);
		});
		listeners.push(dying);
		let successor: Promise<IpcServer> | undefined;
		const starts = mockStarts(() => {
			successor ??= Promise.resolve(closing).then(serveAll);
		});
		try {
			expect(await pingOnce()).toBe("ping");
			expect(refusals, "no dial reached the daemon that was shutting down").toBeGreaterThan(0);
			expect(starts.count, "the client reached a daemon it did not start").toBeGreaterThan(0);
		} finally {
			if (successor) listeners.push(await successor);
		}
	}, 30_000);
});
