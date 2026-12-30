import { expect, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { IpcConnection, ipcEndpoint, IpcServer } from "@oh-my-pi/pi-natives";
import { postmortem } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { connectSharedWorker, LazyWorkerHandle, WORKER_CONNECTION_CLOSED } from "../src/subprocess/shared-worker";
import {
	createUnavailableWorker,
	createWorkerSubprocess,
	type RefCountedWorkerHandle,
} from "../src/subprocess/worker-client";
import { emptyMirrorState, RemoteAgentSession, SessionHostClient } from "../src/thread/remote-agent-session";
import type { RemoteObject } from "../src/thread/rpc";
import { type EventBusProtocol, RemoteEventBus } from "../src/thread/services/runtime-remote";
import type { SessionHostProtocol } from "../src/thread/session-mirror";

test("lazy link delivers both queued responses and rejects an independent request on close", async () => {
	type Response = { id: number; value: string };
	const connection = Promise.withResolvers<RefCountedWorkerHandle<number, Response>>();
	const handle = new LazyWorkerHandle(() => connection.promise);
	const pending = new Map<number, PromiseWithResolvers<string>>();
	for (const id of [1, 2]) {
		pending.set(id, Promise.withResolvers<string>());
		handle.send(id);
	}
	const first = pending.get(1)!;
	const second = pending.get(2)!;
	const sent: number[] = [];
	const reference: string[] = [];
	let receive!: (response: Response) => void;
	let close!: (reason: Error) => void;
	handle.ref();
	handle.onMessage(({ id }) => {
		if (id === 1) throw new Error("lazy message observer sentinel");
	});
	handle.onMessage(({ id, value }) => {
		pending.get(id)?.resolve(value);
		pending.delete(id);
	});
	handle.onError(() => {
		throw new Error("lazy error observer sentinel");
	});
	handle.onError(error => {
		for (const request of pending.values()) request.reject(error);
		pending.clear();
	});
	try {
		connection.resolve({
			send: id => sent.push(id),
			onMessage: handler => {
				receive = handler;
				return () => {};
			},
			onError: handler => {
				close = handler;
				return () => {};
			},
			ref: () => reference.push("ref"),
			unref: () => reference.push("unref"),
			terminate: async () => {},
		});
		await connection.promise;
		expect([sent, reference]).toEqual([[1, 2], ["ref"]]);
		const deliveries: unknown[] = [];
		for (const response of [
			{ id: 1, value: "one" },
			{ id: 2, value: "two" },
		]) {
			try {
				receive(response);
			} catch (error) {
				deliveries.push(error);
			}
		}
		expect(await second.promise).toBe("two");
		expect([pending.has(1), deliveries]).toEqual([false, []]);
		expect(await first.promise).toBe("one");
		const third = Promise.withResolvers<string>();
		const rejected = third.promise.catch(error => error);
		pending.set(3, third);
		handle.send(3);
		const reason = new Error(`${WORKER_CONNECTION_CLOSED}: actual test close`);
		expect(() => close(reason)).not.toThrow();
		expect(await rejected).toBe(reason);
		expect(sent).toEqual([1, 2, 3]);
	} finally {
		await handle.terminate();
	}
});

test("lazy link reports a failed connect despite its first error observer", async () => {
	const connection = Promise.withResolvers<RefCountedWorkerHandle<never, never>>();
	const handle = new LazyWorkerHandle(() => connection.promise);
	const failures: Error[] = [];
	const failure = new Error("actual connect failure");
	handle.onError(() => {
		throw new Error("failed-connect observer sentinel");
	});
	handle.onError(error => failures.push(error));
	try {
		connection.reject(failure);
		await setImmediate();
		expect(failures).toEqual([failure]);
	} finally {
		await handle.terminate();
	}
});

test("shared socket delivers later responses and its genuine close after observer failures", async () => {
	using directory = TempDir.createSync("shared-worker-observers-");
	const sockets = new Set<IpcConnection>();
	const server = await IpcServer.listen(ipcEndpoint(directory.path(), "probe"), { framing: "lines" }, socket => {
		sockets.add(socket);
		socket.start(
			line => {
				const request = JSON.parse(line);
				if (request.type === "ping") socket.send(JSON.stringify({ type: "pong", id: request.id, tag: "test" }));
				else if (request.type === "close") socket.destroy();
				else socket.send(JSON.stringify(request));
			},
			() => sockets.delete(socket),
		);
	});
	try {
		const handle = await connectSharedWorker<{ type: string }, { type: string }>(
			{
				label: "observer socket test",
				tag: "test",
				spawn: async () => {
					throw new Error("existing socket must be adopted");
				},
			},
			directory.path(),
			"probe",
		);
		try {
			const messages: string[] = [];
			const both = Promise.withResolvers<void>();
			const close = Promise.withResolvers<Error>();
			handle.onMessage(message => {
				if (message.type === "first") throw new Error("socket message observer sentinel");
			});
			handle.onMessage(message => {
				messages.push(message.type);
				if (message.type === "second") both.resolve();
			});
			handle.onError(() => {
				throw new Error("socket close observer sentinel");
			});
			handle.onError(close.resolve);
			handle.send({ type: "first" });
			handle.send({ type: "second" });
			await both.promise;
			expect(messages).toEqual(["first", "second"]);
			handle.send({ type: "close" });
			expect((await close.promise).message).toBe(WORKER_CONNECTION_CLOSED);
		} finally {
			await handle.terminate();
		}
	} finally {
		for (const socket of sockets) socket.destroy();
		server.close();
	}
});

test("subprocess IPC delivers two frames then rejects with the real exit and stderr tail", async () => {
	const worker = createWorkerSubprocess<string>({
		spawnCommand: {
			cmd: [
				process.execPath,
				"-e",
				'process.on("message", value => { if (value === "exit") { console.error("worker stderr witness"); process.exit(37); } process.send(value); });',
			],
		},
		env: {},
		exitLabel: "observer child",
	});
	try {
		const delivered: string[] = [];
		const readyToExit = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<Error>();
		worker.inbound.add(value => {
			if (value === "first") throw new Error("IPC arrival observer sentinel");
		});
		worker.inbound.add(value => {
			delivered.push(value);
			if (value === "second") readyToExit.resolve();
		});
		worker.errors.add(() => {
			throw new Error("IPC exit observer sentinel");
		});
		worker.errors.add(failed.resolve);
		worker.proc.send("first");
		worker.proc.send("second");
		await readyToExit.promise;
		expect(delivered).toEqual(["first", "second"]);
		worker.proc.send("exit");
		expect((await failed.promise).message).toMatch(/observer child exited with code 37[\s\S]*worker stderr witness/);
	} finally {
		if (worker.proc.exitCode === null) worker.proc.kill();
		await worker.proc.exited;
	}
});

test("malformed IPC still notifies pending requests and recycles its worker", async () => {
	let fault!: (error: Error) => void;
	const injected = spyOn(postmortem, "registerWorkerIpcFaultHandler").mockImplementation(handler => {
		fault = handler;
		return () => {};
	});
	const worker = createWorkerSubprocess<never>({
		spawnCommand: { cmd: [process.execPath, "-e", 'process.on("message", () => {});'] },
		env: {},
		exitLabel: "malformed worker",
	});
	try {
		const reports: Error[] = [];
		worker.errors.add(() => {
			throw new Error("malformed IPC observer sentinel");
		});
		worker.errors.add(error => reports.push(error));
		const malformed = new TypeError("Unable to deserialize data.");
		expect(() => fault(malformed)).not.toThrow();
		expect(reports).toHaveLength(1);
		expect(reports[0].cause).toBe(malformed);
		expect(reports[0].message).toMatch(/malformed IPC frame; recycling worker/);
		expect(worker.intentionalExit.value).toBe(true);
		await worker.proc.exited;
		expect(worker.proc.signalCode).toBe("SIGKILL");
	} finally {
		injected.mockRestore();
		if (worker.proc.exitCode === null && worker.proc.signalCode === null) worker.proc.kill();
		await worker.proc.exited;
	}
});

test("unavailable worker replies on its existing microtask despite a failed observer", async () => {
	type Request = { type: string; id: string };
	type Reply = Request & { error?: string };
	const handle = createUnavailableWorker<Request, Reply>(new Error("worker unavailable"));
	const replies: Reply[] = [];
	handle.onMessage(() => {
		throw new Error("unavailable worker observer sentinel");
	});
	handle.onMessage(reply => replies.push(reply));
	try {
		handle.send({ type: "ping", id: "probe" });
		handle.send({ type: "run", id: "request" });
		expect(replies).toEqual([]);
		await Promise.resolve();
		expect(replies).toEqual([
			{ type: "pong", id: "probe" },
			{ type: "error", id: "request", error: "worker unavailable" },
		]);
	} finally {
		await handle.terminate();
	}
});

test("remote presence failure preserves the sibling, presence state and later emits", () => {
	let notifyPresence!: (value: boolean) => void;
	const emissions: unknown[][] = [];
	const remote = {
		callSync(_method: string, _channel: string, onPresence: (value: boolean) => void) {
			notifyPresence = onPresence;
			return false;
		},
		notify: (...args: unknown[]) => emissions.push(args),
	} as unknown as RemoteObject<EventBusProtocol>;
	const bus = new RemoteEventBus(remote);
	const presence: boolean[] = [];
	bus.watchListeners("channel", next => {
		if (next) throw new Error("presence observer sentinel");
	});
	bus.watchListeners("channel", next => presence.push(next));
	bus.emit("channel", "initially dropped");
	expect(() => notifyPresence(true)).not.toThrow();
	bus.emit("channel", "forwarded");
	notifyPresence(false);
	bus.emit("channel", "later dropped");
	expect([presence, emissions]).toEqual([[true, false], [["emit", "channel", "forwarded"]]]);
});

test("remote session keeps event and run-state snapshots after a hostile observer throw", () => {
	const host: RemoteObject<SessionHostProtocol> = {
		id: 1,
		call: async () => {
			throw new Error("unexpected remote call");
		},
		callSync: () => {
			throw new Error("unexpected sync call");
		},
		notify: () => {},
	};
	const session = new RemoteAgentSession({
		key: "observer-test",
		home: "w1",
		agentId: "agent",
		host: new SessionHostClient(host),
		state: emptyMirrorState(),
		messages: [],
	});
	const observations: string[] = [];
	session.subscribe(() => {
		remove();
		throw Object.create(null);
	});
	const remove = session.subscribe(event => observations.push(event.type));
	session.subscribeRunState(() => {
		throw Object.create(null);
	});
	session.subscribeRunState(state => observations.push(state));
	expect(() => session.applyEvent({ type: "agent_start" })).not.toThrow();
	session.applyEvent({ type: "agent_start" });
	expect(() => session.applyRunState("idle")).not.toThrow();
	expect(observations).toEqual(["agent_start", "idle"]);
});
