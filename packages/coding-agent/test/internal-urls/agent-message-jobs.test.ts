import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";

let manager: AsyncJobManager;
let ownerNotices: string[];
let otherNotices: string[];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	InternalUrlRouter.resetForTests();
	ownerNotices = [];
	otherNotices = [];
	manager = new AsyncJobManager({
		maxRunningJobs: 8,
		onJobComplete: (_id, text) => {
			otherNotices.push(text);
		},
	});
	manager.registerDeliverySink("Main", (_id, text) => {
		ownerNotices.push(text);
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

function makeWriteTool(sessionFile: string | null = null, jobManager: AsyncJobManager | null = manager): WriteTool {
	const registry = AgentRegistry.global();
	registry.register({ id: "Main", displayName: "main", kind: "main", session: null });
	const session: ToolSession = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated(),
		agentRegistry: registry,
		asyncJobManager: jobManager ?? undefined,
		getAgentId: () => "Main",
		getSessionFile: () => sessionFile,
		getSessionSpawns: () => null,
	};
	return new WriteTool(session);
}

function registerPeer(
	id: string,
	deliver: (msg: IrcMessage) => void | Promise<void>,
	sessionFile = `/tmp/${id}.jsonl`,
): void {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		sessionFile,
		session: {
			deliverIrcMessage: async (msg: IrcMessage) => {
				await deliver(msg);
				return "injected";
			},
		} as unknown as AgentSession,
	});
}

it("returns queued while delivery is held and delivers an aliased direct send and broadcast in order", async () => {
	const write = makeWriteTool();
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const delivered: Array<{ body: string; progress?: boolean }> = [];
	registerPeer("Peer", async msg => {
		if (msg.body === "first") {
			entered.resolve();
			await gate.promise;
		}
		delivered.push({ body: msg.body, progress: msg.progress });
	});
	expect(AgentRegistry.global().bindLiveName("Alias", "Peer", "/tmp/Peer.jsonl")).toBe(true);
	const first = write.execute("message-first", { path: "agent://Alias?progress", content: "first" });
	let broadcast: typeof first | undefined;
	try {
		await entered.promise;
		broadcast = write.execute("message-broadcast", { path: "agent://all", content: "second" });
		const checkpoint = Promise.withResolvers<"delivery blocked">();
		setImmediate(() => checkpoint.resolve("delivery blocked"));
		const queued = await Promise.race([Promise.all([first, broadcast]), checkpoint.promise]);
		expect(queued).not.toBe("delivery blocked");
		if (typeof queued === "string") throw new Error(queued);
		expect(queued.map(result => result.details?.message)).toEqual([
			expect.objectContaining({ from: "Main", to: "Alias", jobId: expect.any(String) }),
			expect.objectContaining({ from: "Main", to: "all", jobId: expect.any(String) }),
		]);
		expect(queued.every(result => result.details?.message?.receipts === undefined)).toBe(true);
		expect(delivered).toEqual([]);
	} finally {
		gate.resolve();
		await Promise.all([first, broadcast]);
		await manager.waitForAll();
	}
	await manager.drainDeliveries();
	expect(delivered).toEqual([
		{ body: "first", progress: true },
		{ body: "second", progress: undefined },
	]);
	expect(manager.getRecentJobs(undefined, { ownerId: "Main" }).map(job => job.status)).toEqual([
		"completed",
		"completed",
	]);
	expect(ownerNotices).toEqual([]);
	expect(otherNotices).toEqual([]);
});

it("reports each failed send once while a broadcast's other leg can still deliver", async () => {
	const write = makeWriteTool();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const healthy = Promise.withResolvers<void>();
	const failingAttempts: string[] = [];
	registerPeer("Failing", async msg => {
		failingAttempts.push(msg.body);
		if (msg.body === "direct payload") {
			entered.resolve();
			await release.promise;
		}
		throw new Error("hand-off refused");
	});
	registerPeer("Healthy", () => healthy.resolve());
	const direct = write.execute("message-direct", { path: "agent://Failing", content: "direct payload" });
	let broadcast: typeof direct | undefined;
	try {
		await entered.promise;
		broadcast = write.execute("message-broadcast", { path: "agent://all", content: "broadcast payload" });
		const checkpoint = Promise.withResolvers<"blocked">();
		setImmediate(() => checkpoint.resolve("blocked"));
		expect(await Promise.race([healthy.promise, checkpoint.promise])).not.toBe("blocked");
		expect(failingAttempts).toEqual(["direct payload"]);
	} finally {
		release.resolve();
		await Promise.all([direct, broadcast]);
		await manager.waitForAll();
	}
	await manager.drainDeliveries();
	expect((await direct).isError).toBe(false);
	expect((await broadcast)?.isError).toBe(false);
	expect(failingAttempts).toEqual(["direct payload", "broadcast payload"]);
	expect(ownerNotices).toHaveLength(2);
	expect(ownerNotices[0]).toContain("hand-off refused");
	expect(ownerNotices[1]).toContain("1 of 2");
	expect(ownerNotices.join("\n")).not.toContain("payload");
	expect(otherNotices).toEqual([]);
});

it("settles an empty broadcast without pushing a completion notice", async () => {
	const write = makeWriteTool();
	const result = await write.execute("message-empty", { path: "agent://all", content: "no peers" });
	await manager.waitForAll();
	await manager.drainDeliveries();
	const job = manager.getRecentJobs(undefined, { ownerId: "Main" })[0];
	expect(job?.status).toBe("completed");
	expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining(job!.id) });
	expect(ownerNotices).toEqual([]);
	expect(otherNotices).toEqual([]);
});

it("delivers to a live peer while the same sender is waiting for a different peer to revive", async () => {
	const write = makeWriteTool();
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const reviving = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const liveReceived = Promise.withResolvers<string>();
	const parkedMessages: string[] = [];
	registry.register({ id: "Parked", displayName: "Parked", kind: "sub", session: null, status: "parked" });
	lifecycle.adopt("Parked", {
		idleTtlMs: 0,
		revive: async () => {
			reviving.resolve();
			await release.promise;
			return {
				deliverIrcMessage: async (message: IrcMessage) => {
					parkedMessages.push(message.body);
					return "injected";
				},
			} as unknown as AgentSession;
		},
	});
	registerPeer("Live", message => liveReceived.resolve(message.body));
	try {
		const parked = await write.execute("held-revival", { path: "agent://Parked", content: "wake up" });
		expect(parked.details?.message?.jobId).toBeDefined();
		await reviving.promise;
		const live = await write.execute("unrelated-peer", { path: "agent://Live", content: "live hand-off" });
		expect(live.details?.message?.jobId).toBeDefined();
		const checkpoint = Promise.withResolvers<undefined>();
		setImmediate(() => checkpoint.resolve(undefined));
		expect(await Promise.race([liveReceived.promise, checkpoint.promise])).toBe("live hand-off");
		expect(parkedMessages).toEqual([]);
	} finally {
		release.resolve();
		await manager.waitForAll();
	}
	expect(parkedMessages).toEqual(["wake up"]);
});

it("orders a discovered journal basename in its tree without holding the same basename in another tree", async () => {
	const tmp = TempDir.createSync("@omp-peer-alias-");
	const rootFile = path.join(tmp.path(), "Main.jsonl");
	const branchFile = path.join(tmp.path(), "Main", "Branch.jsonl");
	const journalFile = path.join(tmp.path(), "Main", "DiscoveredJournal.jsonl");
	await Bun.write(rootFile, "");
	await Bun.write(branchFile, "");
	const write = makeWriteTool(path.join(tmp.path(), "Main", "Branch", "Terminal.jsonl"));
	const registry = AgentRegistry.global();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const otherReceived = Promise.withResolvers<string>();
	const delivered: string[] = [];
	registerPeer(
		"Live",
		message => {
			delivered.push(message.body);
		},
		journalFile,
	);
	registerPeer(
		"Other",
		message => otherReceived.resolve(message.body),
		path.join(tmp.path(), "OtherTree", "DiscoveredJournal.jsonl"),
	);
	const discovery = vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementation(async () => {
		entered.resolve();
		await release.promise;
		registry.bindLiveName("DiscoveredJournal", "Live", journalFile);
		return rootFile;
	});
	try {
		const unknown = await write.execute("lookup-journal", {
			path: "agent://DiscoveredJournal",
			content: "first",
		});
		expect(unknown.details?.message?.jobId).toBeDefined();
		await entered.promise;
		expect(registry.get("DiscoveredJournal")).toBeUndefined();
		await write.execute("known-peer", { path: "agent://Live", content: "second" });
		await write.execute("another-tree", { path: "agent://Other", content: "unrelated" });
		const checkpoint = Promise.withResolvers<undefined>();
		setImmediate(() => checkpoint.resolve(undefined));
		expect(await Promise.race([otherReceived.promise, checkpoint.promise])).toBe("unrelated");
		expect(delivered).toEqual([]);
	} finally {
		release.resolve();
		await manager.waitForAll();
		discovery.mockRestore();
		tmp.removeSync();
	}
	expect(delivered).toEqual(["first", "second"]);
});

it("orders a shared-journal alias with its live peer while a separate broadcast leg delivers", async () => {
	const write = makeWriteTool();
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const reviving = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const other = Promise.withResolvers<string>();
	const delivered: string[] = [];
	registerPeer("Live", message => {
		delivered.push(message.body);
	});
	registerPeer("Other", message => other.resolve(message.body));
	const live = registry.get("Live")?.session;
	if (!live) throw new Error("Missing live fixture");
	registry.register({
		id: "JournalAlias",
		displayName: "JournalAlias",
		kind: "sub",
		session: null,
		sessionFile: "/tmp/Live.jsonl",
		status: "parked",
	});
	const ensureLive = lifecycle.ensureLiveTarget.bind(lifecycle);
	const revival = vi.spyOn(lifecycle, "ensureLiveTarget").mockImplementation(async (id, options) => {
		if (id !== "JournalAlias") return ensureLive(id, options);
		reviving.resolve();
		await release.promise;
		return { session: live, agentId: "Live", revived: false };
	});
	try {
		await write.execute("through-journal", { path: "agent://JournalAlias", content: "first" });
		await reviving.promise;
		await write.execute("shared-journal-broadcast", { path: "agent://all", content: "second" });
		const checkpoint = Promise.withResolvers<undefined>();
		setImmediate(() => checkpoint.resolve(undefined));
		expect(await Promise.race([other.promise, checkpoint.promise])).toBe("second");
		expect(delivered).toEqual([]);
	} finally {
		release.resolve();
		await manager.waitForAll();
		revival.mockRestore();
	}
	expect(delivered).toEqual(["first", "second"]);
});

it("admits a managed shell job while eight accepted peer writes await delivery", async () => {
	const write = makeWriteTool();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const bodies = Array.from({ length: 8 }, (_, index) => `message ${index + 1}`);
	const delivered: string[] = [];
	registerPeer("Held", async message => {
		entered.resolve();
		await release.promise;
		delivered.push(message.body);
	});
	try {
		const accepted = [];
		for (const body of bodies) {
			const result = await write.execute("held-send", { path: "agent://Held", content: body });
			const jobId = result.details?.message?.jobId;
			if (!jobId) throw new Error(`Expected a job ID for ${body}`);
			accepted.push(jobId);
		}
		await entered.promise;
		expect(new Set(accepted).size).toBe(bodies.length);
		expect(delivered).toEqual([]);
		const shell = manager.register("bash", "managed shell work", async () => "shell work finished");
		await manager.getJob(shell)?.promise;
		expect(manager.getJob(shell)?.resultText).toBe("shell work finished");
		expect(delivered).toEqual([]);
	} finally {
		release.resolve();
		await manager.waitForAll();
	}
	expect(delivered).toEqual(bodies);
});

it("delivers a queued peer message while all execution slots are occupied", async () => {
	const write = makeWriteTool();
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
		for (const queued of [false, true]) {
			expect(() => manager.register("task", "another task", async () => "unexpected", { queued })).toThrow(
				"Background job limit reached",
			);
		}
		expect(ownerNotices).toEqual([]);
	} finally {
		release.resolve("");
		await manager.waitForAll();
	}
});

it("retains the native direct receipt when the session has no job manager", async () => {
	const write = makeWriteTool(null, null);
	const received: string[] = [];
	registerPeer("Peer", message => {
		received.push(message.body);
	});
	const result = await write.execute("direct-only", { path: "agent://Peer", content: "delivered inline" });
	expect(received).toEqual(["delivered inline"]);
	expect(result.details?.message?.receipts).toEqual([{ to: "Peer", outcome: "injected" }]);
	expect(ownerNotices).toEqual([]);
});
