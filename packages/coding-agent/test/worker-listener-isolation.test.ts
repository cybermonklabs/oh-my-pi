import { expect, spyOn, test } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createWorkerSubprocess } from "../src/subprocess/worker-client";
import { emptyMirrorState, RemoteAgentSession, SessionHostClient } from "../src/thread/remote-agent-session";
import type { RemoteObject } from "../src/thread/rpc";
import { type EventBusProtocol, RemoteEventBus } from "../src/thread/services/runtime-remote";
import type { SessionHostProtocol } from "../src/thread/session-mirror";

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
	const { sessionStats, effectiveExtensionRoots, hasPendingWake, ...state } = emptyMirrorState();
	const session = new RemoteAgentSession({
		key: "observer-test",
		home: "w1",
		agentId: "agent",
		host: new SessionHostClient(host),
		state: {
			...state,
			ownSessionStats: sessionStats,
			extensionRoots: effectiveExtensionRoots,
			pendingWake: hasPendingWake,
		},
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
	expect(() => session.applyEvent({ type: "agent_start" }, undefined)).not.toThrow();
	session.applyEvent({ type: "agent_start" }, undefined);
	expect(() => session.applyRunState("idle")).not.toThrow();
	expect(observations).toEqual(["agent_start", "idle"]);
});
