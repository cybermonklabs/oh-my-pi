import { expect, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { DaemonSnapshot } from "@oh-my-pi/pi-tui/tools/daemon";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { AgentActivityIndex } from "../src/activity";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { type DownloadActivity, onDownloadActivity, trackDownload, withDownload } from "../src/downloads/activity";
import * as brokerClients from "../src/launch/client";
import type { DaemonCompletionNotification } from "../src/launch/protocol";
import { hasLiveOwnedService, listServices, waitForOwnedServiceCompletion } from "../src/launch/services";
import { RpcSubagentRegistry } from "../src/modes/rpc/rpc-subagents";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import * as streamTui from "../src/stream/console-tui";
import { runStreamConsole } from "../src/stream/streamer";
import type { ToolSession } from "../src/tools";
import { EventBus } from "../src/utils/event-bus";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

for (const fault of ["running", "progress", "done", null] as const) {
	const condition = fault === null ? "with healthy observers" : `when ${fault} observer throws`;
	test(`download keeps the work value and independent snapshots ${condition}`, async () => {
		const trace: string[] = [];
		const copies: DownloadActivity[] = [];
		const states: string[] = [];
		const first = onDownloadActivity(activity => {
			const state = activity.state === "running" && activity.loaded === 3 ? "progress" : activity.state;
			trace.push(`first:${state}`);
			activity.label = "changed by first observer";
			if (state === fault) throw new Error(`download ${fault} observer sentinel`);
		});
		const second = onDownloadActivity(activity => {
			const state = activity.state === "running" && activity.loaded === 3 ? "progress" : activity.state;
			trace.push(`second:${state}`);
			copies.push(activity);
			states.push(state);
		});
		try {
			const value = { payload: "completed" };
			const result = await withDownload("Independent download", async tracker => {
				trace.push("work");
				tracker.update({ detail: "next file", loaded: 3, total: 4 });
				return value;
			}).catch(error => error);
			expect([trace, result]).toEqual([
				[
					"first:running",
					"second:running",
					"work",
					"first:progress",
					"second:progress",
					"first:done",
					"second:done",
				],
				value,
			]);
			expect(result).toBe(value);
			expect(states).toEqual(["running", "progress", "done"]);
			expect(copies.map(({ label, loaded, state }) => [label, loaded, state])).toEqual([
				["Independent download", undefined, "running"],
				["Independent download", 3, "running"],
				["Independent download", 3, "done"],
			]);
			expect(new Set(copies).size).toBe(3);
			expect(new Set(copies.map(copy => copy.id)).size).toBe(1);
		} finally {
			second();
			first();
		}
	});
}

for (const [kind, original, expected] of [
	["Error", new Error("work failed"), "work failed"],
	["unprintable", Object.create(null), "<unprintable thrown value>"],
	["undefined", undefined, "undefined"],
] as const) {
	test(`download preserves the exact ${kind} work rejection when the failure observer throws`, async () => {
		const notices: DownloadActivity[] = [];
		const first = onDownloadActivity(activity => {
			if (activity.state === "failed") throw new Error("failed download observer sentinel");
		});
		const second = onDownloadActivity(activity => notices.push(activity));
		try {
			const result = await withDownload("Failure", () => Promise.reject(original)).then(
				value => ({ value }),
				error => ({ error }),
			);
			expect(result).toHaveProperty("error");
			if ("error" in result) expect(result.error).toBe(original);
			expect(notices.map(({ state, error }) => [state, error])).toEqual([
				["running", undefined],
				["failed", expected],
			]);
		} finally {
			second();
			first();
		}
	});
}

test("direct download tracking still reaches a terminal state and ignores later changes", () => {
	const states: string[] = [];
	const first = onDownloadActivity(() => {
		throw Object.create(null);
	});
	const second = onDownloadActivity(activity => states.push(activity.state));
	try {
		const tracker = trackDownload("Manual");
		tracker.done();
		tracker.fail(new Error("late"));
		tracker.update({ detail: "late" });
		expect(states).toEqual(["running", "done"]);
	} finally {
		second();
		first();
	}
});

test("roster disposal reaches the second observer and clears subscriptions after a throw", () => {
	const registry = new RpcSubagentRegistry(new EventBus(), () => {});
	registry.handleLifecycle({
		id: "Worker",
		index: 0,
		agent: "task",
		agentSource: "bundled",
		description: "Worker",
		status: "started",
		parentToolCallId: "parent",
	});
	const seen: string[][] = [];
	const off = registry.onChange(() => {
		throw new Error("roster observer sentinel");
	});
	registry.onChange(() => seen.push(registry.getSubagents().map(snapshot => snapshot.id)));
	try {
		expect(registry.getSubagents().map(snapshot => snapshot.id)).toEqual(["Worker"]);
		expect(() => registry.dispose()).not.toThrow();
		registry.clear();
		expect(seen).toEqual([[]]);
	} finally {
		off();
		registry.dispose();
	}
});

test("journal activity delivers both updates, keeping its committed cursor after an observer throws", async () => {
	const entry = (id: string, timestamp: number, content: string) =>
		`${JSON.stringify({ type: "message", id, timestamp, message: { role: "assistant", timestamp, content } })}\n`;
	let transcript = entry("first", 1, "First response");
	const reads: number[] = [];
	const activity = new AgentActivityIndex({
		remote: {
			async readTranscript(_agentId, fromByte) {
				reads.push(fromByte);
				const bytes = Buffer.from(transcript);
				return { text: bytes.subarray(fromByte).toString(), newSize: bytes.length };
			},
		},
	});
	const views: string[][] = [];
	activity.onChange(() => {
		throw new Error("activity observer sentinel");
	});
	activity.onChange(() => views.push(activity.query().map(row => row.summary)));
	await activity.sync("Worker");
	const offset = Buffer.byteLength(transcript);
	transcript += entry("second", 2, "Second response");
	await activity.sync("Worker");
	expect(reads).toEqual([Number.MAX_SAFE_INTEGER, 0, offset]);
	expect(views[0]).toEqual(["First response"]);
	expect(views[1].sort()).toEqual(["First response", "Second response"]);
});

test("an IRC hold still returns its release and publishes acquisition and release after an observer throws", async () => {
	using directory = TempDir.createSync("irc-observer-");
	const auth = createInMemoryAuthStorage();
	const session = new AgentSession({
		agent: new Agent(),
		sessionManager: SessionManager.inMemory(directory.path()),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(auth),
	});
	const values: boolean[] = [];
	const off = session.subscribeIrcWakeHolds(() => {
		throw new Error("IRC hold observer sentinel");
	});
	session.subscribeIrcWakeHolds(() => values.push(session.ircWakesPending));
	try {
		const release = session.holdIrcWakes();
		expect(session.ircWakesPending).toBe(true);
		release();
		release();
		expect(values).toEqual([true, false]);
		expect(session.ircWakesPending).toBe(false);
	} finally {
		off();
		await session.dispose();
		auth.close();
	}
});

for (const path of ["completion", "dispose", "session change"] as const) {
	test(`service ${path} keeps cleanup and wakes the sibling after an observer throws`, async () => {
		const daemon: DaemonSnapshot = {
			name: "service",
			id: "service-id",
			state: "running",
			createdAt: 1,
			startedAt: 1,
			restartCount: 0,
			outputBytes: 0,
			owner: "session",
			persist: false,
			detached: false,
		};
		const notice: DaemonCompletionNotification = {
			event: "daemon-completed",
			completionId: "finished",
			owner: "session",
			daemon: { ...daemon, state: "exited", exitCode: 0 },
		};
		let deliver!: (message: DaemonCompletionNotification) => void | Promise<void>;
		let dispose!: () => void;
		let change!: () => void;
		const trace: string[] = [];
		const client: brokerClients.DaemonBrokerClient = {
			projectDir: "/service-test",
			async request(operation) {
				if (operation.op !== "list") throw new Error("unexpected service broker operation");
				return { op: "list", daemons: [daemon] };
			},
			onCompletion(_owner, sink) {
				deliver = sink;
				return options => {
					if (options?.preservePending) trace.push("unsubscribed");
				};
			},
			onReconnect: () => () => {},
			close() {},
		};
		const session: ToolSession = {
			cwd: client.projectDir,
			hasUI: false,
			settings: Settings.isolated(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionId: () => "session",
			registerDisposeCallback(callback) {
				dispose = callback;
			},
			registerSessionChangeCallback(callback) {
				change = callback;
			},
			queueLaunchCompletion: async () => {
				trace.push("queued completion");
			},
		};
		const broker = spyOn(brokerClients, "daemonClientForProject").mockResolvedValue(client);
		const signal = new AbortController().signal;
		const remove = spyOn(signal, "removeEventListener").mockImplementation(() => {
			throw new Error("service observer sentinel");
		});
		try {
			await listServices(session);
			expect(hasLiveOwnedService(session)).toBe(true);
			void waitForOwnedServiceCompletion(session, signal);
			void waitForOwnedServiceCompletion(session).then(() => trace.push("second waiter"));
			if (path === "completion") await deliver(notice);
			else if (path === "dispose") dispose();
			else change();
			await Promise.resolve();
			expect(hasLiveOwnedService(session)).toBe(false);
			expect(trace).toEqual([path === "completion" ? "queued completion" : "unsubscribed", "second waiter"]);
		} finally {
			remove.mockRestore();
			broker.mockRestore();
		}
	});
}

test("stream console reaches a second observer and still shuts down after an observer throws", async () => {
	using directory = TempDir.createSync("stream-observer-");
	const token = Promise.withResolvers<null>();
	const saved = [process.stdin, process.stdout].map(stream => Object.getOwnPropertyDescriptor(stream, "isTTY"));
	for (const stream of [process.stdin, process.stdout])
		Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
	const trace: string[] = [];
	const tui = spyOn(streamTui, "runStreamTui").mockImplementation(async (host, info) => {
		const first = info.subscribe(event => {
			if (event.t === "title") throw new Error("stream observer sentinel");
		});
		const second = info.subscribe(event => {
			if (event.t === "title") trace.push(event.title);
			if (event.t === "link" && event.state === "stopped") trace.push("stopped");
		});
		try {
			expect(info.initialEvents.map(event => event.t)).toEqual(["notice", "title", "link"]);
			host.setTitle("First frame");
			host.setTitle("Second frame");
		} finally {
			await host.close();
			second();
			first();
		}
	});
	try {
		const result = await runStreamConsole({
			projectDir: directory.path(),
			title: "initial",
			hostUrl: "ws://127.0.0.1:1",
			token: () => token.promise,
		});
		expect([result, trace]).toEqual([0, ["First frame", "Second frame", "stopped"]]);
	} finally {
		token.resolve(null);
		await setImmediate();
		tui.mockRestore();
		for (const [index, stream] of [process.stdin, process.stdout].entries()) {
			const descriptor = saved[index];
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		}
	}
});
