import { afterEach, beforeEach, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { TempDir } from "@oh-my-pi/pi-utils";
import { inspectedResult } from "../helpers/job-result";

let manager: AsyncJobManager;
let notices: string[];
let otherNotices: string[];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	notices = [];
	otherNotices = [];
	manager = new AsyncJobManager({
		maxRunningJobs: 8,
		onJobComplete: (_id, text) => {
			otherNotices.push(text);
		},
	});
	manager.registerDeliverySink("Main", (_id, text) => {
		notices.push(text);
	});
	manager.registerDeliverySink("Other", (_id, text) => {
		otherNotices.push(text);
	});
});

afterEach(async () => {
	await manager.dispose();
	IrcBus.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
});

function makeWriteTool(jobManager: AsyncJobManager | undefined): WriteTool {
	const registry = AgentRegistry.global();
	registry.register({ id: "Main", displayName: "main", kind: "main", session: null });
	const session: ToolSession = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(),
		agentRegistry: registry,
		asyncJobManager: jobManager,
		getAgentId: () => "Main",
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
	return new WriteTool(session);
}

/** A live peer's session, running a turn (`isStreaming`), which is what a broadcast selects by. */
function recipient(deliver: (message: IrcMessage) => void | Promise<void>): AgentSession {
	return {
		isStreaming: true,
		deliverIrcMessage: async (message: IrcMessage) => {
			await deliver(message);
			return "injected" as const;
		},
	} as unknown as AgentSession;
}

/** Each case's peers keep their transcripts in a dir of that case's own, not at a fixed name in the shared /tmp. */
const peerDirs: TempDir[] = [];

afterEach(() => {
	for (const dir of peerDirs.splice(0)) dir.removeSync();
});

function registerPeer(id: string, deliver: (message: IrcMessage) => void | Promise<void>): string {
	const dir = TempDir.createSync("@omp-agent-message-jobs-");
	peerDirs.push(dir);
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		sessionFile: dir.join(`${id}.jsonl`),
		session: recipient(deliver),
	});
	return dir.join(`${id}.jsonl`);
}

function nextTurn(): Promise<"blocked"> {
	const checkpoint = Promise.withResolvers<"blocked">();
	setImmediate(() => checkpoint.resolve("blocked"));
	return checkpoint.promise;
}

it("returns queued while delivery is held and preserves alias and broadcast order", async () => {
	const write = makeWriteTool(manager);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const delivered: Array<{ body: string; progress?: boolean }> = [];
	const peerFile = registerPeer("Peer", async message => {
		if (message.body === "first") {
			entered.resolve();
			await release.promise;
		}
		delivered.push({ body: message.body, progress: message.progress });
	});
	expect(AgentRegistry.global().bindLiveName("Alias", "Peer", peerFile)).toBe(true);
	const first = write.execute("first-send", { path: "agent://Alias?progress", content: "first" });
	let broadcast: typeof first | undefined;
	try {
		await entered.promise;
		broadcast = write.execute("broadcast", { path: "agent://all", content: "second" });
		const results = await Promise.race([Promise.all([first, broadcast]), nextTurn()]);
		expect(results).not.toBe("blocked");
		if (results === "blocked") throw new Error("Write did not return during the delivery hold");
		expect(results.map(result => result.details?.message)).toEqual([
			expect.objectContaining({ from: "Main", to: "Alias", jobId: expect.any(String) }),
			expect.objectContaining({ from: "Main", to: "all", jobId: expect.any(String) }),
		]);
		expect(results.every(result => result.details?.message?.receipts === undefined)).toBe(true);
		expect(delivered).toEqual([]);
	} finally {
		release.resolve();
		await Promise.all([first, broadcast]);
		await manager.waitForAll();
	}
	await manager.drainDeliveries();
	expect(delivered).toEqual([
		{ body: "first", progress: true },
		{ body: "second", progress: undefined },
	]);
	expect(notices).toEqual([]);
	expect(otherNotices).toEqual([]);
});

it("reports each failed send once and leaves a successful broadcast leg alone", async () => {
	const write = makeWriteTool(manager);
	const received: string[] = [];
	registerPeer("Failing", () => {
		throw new Error("fixture denied hand-off");
	});
	registerPeer("Healthy", message => {
		received.push(message.body);
	});
	const direct = await write.execute("direct", { path: "agent://Failing", content: "private direct payload" });
	const broadcast = await write.execute("broadcast", { path: "agent://all", content: "private broadcast payload" });
	await manager.waitForAll();
	await manager.drainDeliveries();
	expect(direct.isError).toBe(false);
	expect(broadcast.isError).toBe(false);
	expect(received).toEqual(["private broadcast payload"]);
	expect(notices).toHaveLength(2);
	expect(notices[0]).toContain("fixture denied hand-off");
	expect(notices[1]).toContain("1 of 2");
	expect(notices.join("\n")).not.toContain("private");
	expect(otherNotices).toEqual([]);
});

it("delivers to a live peer while waiting for a different peer to revive", async () => {
	const write = makeWriteTool(manager);
	const reviving = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const received = Promise.withResolvers<string>();
	const parked: string[] = [];
	AgentRegistry.global().register({
		id: "Parked",
		displayName: "Parked",
		kind: "sub",
		session: null,
		status: "parked",
	});
	AgentLifecycleManager.global().adopt("Parked", {
		idleTtlMs: 0,
		revive: async () => {
			reviving.resolve();
			await release.promise;
			return recipient(message => {
				parked.push(message.body);
			});
		},
	});
	registerPeer("Live", message => received.resolve(message.body));
	const held = write.execute("revive", { path: "agent://Parked", content: "wake up" });
	try {
		await reviving.promise;
		await write.execute("live", { path: "agent://Live", content: "independent" });
		expect(await Promise.race([received.promise, nextTurn()])).toBe("independent");
		const firstResult = await Promise.race([held, nextTurn()]);
		expect(firstResult).toMatchObject({ details: { message: { jobId: expect.any(String) } } });
		expect(parked).toEqual([]);
	} finally {
		release.resolve();
		await held;
		await manager.waitForAll();
	}
	expect(parked).toEqual(["wake up"]);
});

it("retains the native direct receipt when the session has no job manager", async () => {
	const write = makeWriteTool(undefined);
	const received: string[] = [];
	registerPeer("Peer", message => {
		received.push(message.body);
	});
	const result = await write.execute("direct-only", { path: "agent://Peer", content: "delivered inline" });
	expect(received).toEqual(["delivered inline"]);
	expect(result.details?.message?.receipts).toEqual([{ to: "Peer", outcome: "injected" }]);
	expect(notices).toEqual([]);
});

it("leaves execution capacity for shell work while accepted peer writes are held", async () => {
	const write = makeWriteTool(manager);
	const release = Promise.withResolvers<void>();
	const bodies = Array.from({ length: 8 }, (_, index) => `message ${index + 1}`);
	const received: string[] = [];
	registerPeer("Peer", async message => {
		await release.promise;
		received.push(message.body);
	});
	try {
		for (const body of bodies) {
			const result = await write.execute("held-send", { path: "agent://Peer", content: body });
			expect(result.details?.message?.jobId).toEqual(expect.any(String));
		}
		const shell = manager.register("bash", "ordinary shell work", async () => "finished while delivery was held");
		await manager.getJob(shell)?.promise;
		expect(inspectedResult(manager, shell)?.text).toBe("finished while delivery was held");
		expect(received).toEqual([]);
	} finally {
		release.resolve();
		await manager.waitForAll();
	}
	expect(received).toEqual(bodies);
});

it("delivers a queued peer message while all execution slots are occupied", async () => {
	const write = makeWriteTool(manager);
	const release = Promise.withResolvers<string>();
	const delivered: string[] = [];
	registerPeer("Peer", message => {
		delivered.push(message.body);
	});
	while (!manager.atCapacity) manager.register("task", "occupied slot", () => release.promise);
	try {
		const result = await write.execute("queued-send", { path: "agent://Peer", content: "while tasks wait" });
		expect(result.isError).toBe(false);
		const jobId = result.details?.message?.jobId;
		if (!jobId) throw new Error("Expected the send to return a queued message job");
		const delivery = manager.getJob(jobId);
		await delivery?.promise;
		expect(delivery?.status).toBe("completed");
		expect(delivered).toEqual(["while tasks wait"]);
		expect(manager.atCapacity).toBe(true);
		expect(() => manager.register("bash", "another command", async () => "unexpected")).toThrow();
		expect(notices).toEqual([]);
	} finally {
		release.resolve("");
		await manager.waitForAll();
	}
});

it("settles an empty broadcast without sending a success notice", async () => {
	const write = makeWriteTool(manager);
	const result = await write.execute("empty-broadcast", { path: "agent://all", content: "no peers" });
	const id = result.details?.message?.jobId;
	expect(id).toEqual(expect.any(String));
	await manager.waitForAll();
	await manager.drainDeliveries();
	expect(manager.getJob(id!)?.status).toBe("completed");
	expect(notices).toEqual([]);
	expect(otherNotices).toEqual([]);
});
