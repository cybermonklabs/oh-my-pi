import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as persistedAgents from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { toolSession } from "../helpers/ucodingagen7";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { sessionJsonl } from "../helpers/ucodingagen8";

const received = new Map<string, IrcMessage[]>();
let registry: AgentRegistryApi;

function registerPeer(id: string, status: "running" | "idle" = "running"): void {
	const messages: IrcMessage[] = [];
	received.set(id, messages);
	registry.register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status,
		session: {
			deliverIrcMessage: async (message: IrcMessage) => {
				messages.push(message);
				return status === "idle" ? "woken" : "injected";
			},
		} as AgentSession,
	});
}

function makeSession(options: { senderId?: string; planMode?: boolean } = {}): ToolSession {
	return toolSession("/tmp", {
		getSessionSpawns: () => "*",
		getAgentId: () => options.senderId ?? "Main",
		agentRegistry: registry,
		getPlanModeState: () => (options.planMode ? { enabled: true, planFilePath: "/tmp/plan.md" } : undefined),
	});
}

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registry = AgentRegistry.global();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: null });
	received.clear();
});
afterEach(() => {
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("write agent:// messaging", () => {
	it("delivers the exact content to a live peer and reports a receipt", async () => {
		registerPeer("Scout");
		const tool = new WriteTool(makeSession());
		expect(tool.approval({ path: "agent://Scout", content: "question" })).toBe("read");
		const result = await tool.execute("send", { path: "agent://Scout", content: "question\nanswer?" });
		expect(result.content).toEqual([{ type: "text", text: "Delivered to Scout." }]);
		expect(result.details?.message).toMatchObject({
			op: "send",
			to: "Scout",
			receipts: [{ to: "Scout", outcome: "injected" }],
		});
		expect(received.get("Scout")?.map(message => [message.from, message.body])).toEqual([
			["Main", "question\nanswer?"],
		]);
	});

	it("broadcasts to live peers without reviving parked agents", async () => {
		registerPeer("Scout");
		registerPeer("Reviewer", "idle");
		registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "parked",
		});
		const result = await new WriteTool(makeSession()).execute("broadcast", {
			path: "agent://all",
			content: "update",
		});
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("Broadcast delivered to 2 of 2 peer(s)."),
		});
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["update"]);
		expect(received.get("Reviewer")?.map(message => message.body)).toEqual(["update"]);
		expect(result.details?.message?.receipts).toMatchObject([
			{ to: "Scout", outcome: "injected" },
			{ to: "Reviewer", outcome: "woken" },
		]);
		await expect(new AgentProtocolHandler().resolve(new URL("agent://all") as never)).rejects.toThrow("write-only");
	});

	it("marks ?progress writes as progress and rejects progress broadcasts", async () => {
		registerPeer("Scout");
		const tool = new WriteTool(makeSession());
		await tool.execute("ack", { path: "agent://Scout?progress", content: "on it" });
		expect(received.get("Scout")).toMatchObject([{ to: "Scout", body: "on it", progress: true }]);
		await expect(tool.execute("all", { path: "agent://all?progress", content: "on it" })).rejects.toThrow(
			"?progress",
		);
	});

	it("refuses a subagent's broadcast without waking anyone, while its direct messages still go through", async () => {
		registerPeer("Sender");
		registerPeer("Sibling", "idle");
		const tool = new WriteTool(makeSession({ senderId: "Sender" }));
		const refused = await tool.execute("broadcast", { path: "agent://all", content: "editing auth.ts" });
		expect(refused.isError).toBeTrue();
		expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("Only the main agent can broadcast") });
		expect(received.get("Sibling")).toEqual([]);
		const direct = await tool.execute("direct", { path: "agent://Sibling", content: "who owns auth.ts?" });
		expect(direct.isError).toBeFalsy();
		expect(received.get("Sibling")?.map(message => message.body)).toEqual(["who owns auth.ts?"]);
	});

	it("resolves agent://parent and a miscased id to the registered agent", async () => {
		registerPeer("Scout");
		registerPeer("Worker");
		const tool = new WriteTool(makeSession({ senderId: "Worker" }));
		const toParent = await tool.execute("to-parent", { path: "agent://parent", content: "done?" });
		expect(toParent.details?.message).toMatchObject({ to: "Main", receipts: [{ to: "Main" }] });
		const miscased = await tool.execute("to-scout", { path: "agent://scout", content: "found it" });
		expect(miscased.content).toEqual([{ type: "text", text: "Delivered to Scout." }]);
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["found it"]);
	});

	it("delivers the first miscased write to a cold parked peer in the caller's tree", async () => {
		using dir = TempDir.createSync("@omp-cold-agent-message-");
		const senderFile = dir.join("root", "Sender.jsonl");
		const peerFile = dir.join("root", "Older7.jsonl");
		await Bun.write(dir.join("root.jsonl"), sessionJsonl("cold-message-root"));
		await Bun.write(
			peerFile,
			sessionJsonl("cold-message-older7", [
				{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
			]),
		);
		registerPeer("Sender");
		const messages: IrcMessage[] = [];
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(
			async ref =>
				ref.sessionFile === peerFile
					? async () =>
							({
								deliverIrcMessage: async (message: IrcMessage) => {
									messages.push(message);
									return "woken";
								},
								dispose: async () => {},
							}) as AgentSession
					: undefined,
			() => 0,
		);
		try {
			expect(registry.get("Older7")).toBeUndefined();
			const tool = new WriteTool({
				...makeSession({ senderId: "Sender" }),
				cwd: dir.path(),
				taskDepth: 1,
				getSessionFile: () => senderFile,
			});
			const result = await tool.execute("cold-send", { path: "agent://older7", content: "report status" });
			expect(registry.get("Older7")?.sessionFile).toBe(peerFile);
			expect(result.content).toEqual([{ type: "text", text: "Queued for Older7 (was parked; revived)." }]);
			expect(result.details?.message?.receipts).toMatchObject([{ to: "Older7", outcome: "revived" }]);
			expect(messages).toMatchObject([{ from: "Sender", to: "Older7", body: "report status" }]);
		} finally {
			await lifecycle.dispose();
		}
	});

	it("delivers a queued miscased cold write before a later exact-case write", async () => {
		using dir = TempDir.createSync("@omp-cold-queued-agent-message-");
		const senderFile = dir.join("root", "Sender.jsonl");
		const peerFile = dir.join("root", "Older7.jsonl");
		await Bun.write(dir.join("root.jsonl"), sessionJsonl("queued-message-root"));
		await Bun.write(
			peerFile,
			sessionJsonl("queued-message-older7", [
				{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
			]),
		);
		registerPeer("Sender");
		const messages: IrcMessage[] = [];
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(
			async ref =>
				ref.sessionFile === peerFile
					? async () =>
							({
								deliverIrcMessage: async (message: IrcMessage) => {
									messages.push(message);
									return "woken";
								},
								dispose: async () => {},
							}) as AgentSession
					: undefined,
			() => 0,
		);
		const restored = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const discover = persistedAgents.ensurePersistedRoster;
		const scan = vi.spyOn(persistedAgents, "ensurePersistedRoster").mockImplementationOnce(async (...args) => {
			const root = await discover(...args);
			restored.resolve();
			await release.promise;
			return root;
		});
		const exactReachedBus = Promise.withResolvers<void>();
		const bus = IrcBus.global();
		const send = bus.send.bind(bus);
		const receipts = new Map<string, IrcDeliveryReceipt>();
		const sends = vi.spyOn(bus, "send").mockImplementation(async (message, signal) => {
			const delivery = send(message, signal);
			if (message.body === "second") exactReachedBus.resolve();
			const receipt = await delivery;
			receipts.set(message.body, receipt);
			return receipt;
		});
		const reviveReached = Promise.withResolvers<"revive">();
		const ensureLive = lifecycle.ensureLiveTarget.bind(lifecycle);
		const revivals = vi.spyOn(lifecycle, "ensureLiveTarget").mockImplementation((id, options) => {
			if (id === "Older7") reviveReached.resolve("revive");
			return ensureLive(id, options);
		});
		const manager = new AsyncJobManager({});
		const tool = new WriteTool({
			...makeSession({ senderId: "Sender" }),
			cwd: dir.path(),
			taskDepth: 1,
			getSessionFile: () => senderFile,
			asyncJobManager: manager,
		});
		try {
			expect(registry.get("Older7")).toBeUndefined();
			const first = await tool.execute("first-cold-send", { path: "agent://older7", content: "first" });
			expect(first.details?.message).toMatchObject({ to: "older7", jobId: expect.any(String) });
			await restored.promise;
			expect(registry.get("Older7")).toMatchObject({ status: "parked", session: null, sessionFile: peerFile });
			const second = await tool.execute("later-exact-send", { path: "agent://Older7", content: "second" });
			expect(second.details?.message).toMatchObject({ to: "Older7", jobId: expect.any(String) });
			await exactReachedBus.promise;
			const checkpoint = Promise.withResolvers<"held">();
			setImmediate(() => checkpoint.resolve("held"));
			expect(await Promise.race([reviveReached.promise, checkpoint.promise])).toBe("held");
			expect(messages).toEqual([]);
			release.resolve();
			await manager.waitForAll();
			expect(receipts.get("first")).toEqual({ to: "Older7", outcome: "revived" });
			expect(receipts.get("second")).toEqual({ to: "Older7", outcome: "woken" });
			expect(messages.map(({ to, body }) => ({ to, body }))).toEqual([
				{ to: "Older7", body: "first" },
				{ to: "Older7", body: "second" },
			]);
		} finally {
			release.resolve();
			await manager.waitForAll();
			await manager.dispose();
			scan.mockRestore();
			sends.mockRestore();
			revivals.mockRestore();
			await lifecycle.dispose();
		}
	});

	it("holds a message for a spawned agent that has not started yet, counting it as sent", async () => {
		const manager = new AsyncJobManager({});
		const start = Promise.withResolvers<string>();
		manager.register("task", "Queued", async () => start.promise, {
			id: "Queued",
			agentId: "Queued",
			ownerId: "Main",
			queued: true,
		});
		const session = { ...makeSession(), asyncJobManager: manager } as ToolSession;
		try {
			const result = await new WriteTool(session).execute("early", { path: "agent://Queued", content: "use v2" });
			expect(result.isError).toBeFalsy();
			const jobId = result.details?.message?.jobId;
			if (!jobId) throw new Error("Expected a queued message job");
			const delivery = manager.getJob(jobId);
			if (!delivery) throw new Error(`Expected message job ${jobId}`);
			await delivery.promise;
			expect(delivery.status).toBe("completed");
			expect(IrcBus.global().unansweredSends("Main", 0)).toMatchObject([{ to: "Queued" }]);
			expect(IrcBus.global().take("Queued")).toMatchObject({ from: "Main", to: "Queued", body: "use v2" });
		} finally {
			start.resolve("done");
			await manager.dispose();
		}
	});

	it.each(["Missing", "Stopped"])("reports unavailable recipient %s without delivering", async id => {
		if (id === "Stopped") registry.register({ id, displayName: id, kind: "sub", session: null, status: "aborted" });
		const result = await new WriteTool(makeSession()).execute("unavailable", {
			path: `agent://${id}`,
			content: "hello",
		});
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining(`Failed: ${id} is not running.`),
		});
		expect(result.isError).toBeTrue();
		expect(result.details?.message?.receipts).toMatchObject([{ to: id, outcome: "failed" }]);
	});

	it("rejects messaging when the session has no peer capability", async () => {
		registerPeer("Scout");
		const disabled = makeSession();
		disabled.enableIrc = false;
		await expect(
			new WriteTool(disabled).execute("disabled", { path: "agent://Scout", content: "hello" }),
		).rejects.toThrow("Peer messaging is unavailable in this session.");
		expect(received.get("Scout")).toEqual([]);
	});

	it("rejects subagent sends when task.peerMessaging is off, but not the main agent's", async () => {
		registerPeer("Worker");
		registerPeer("Scout");
		const settings = Settings.isolated({ "task.peerMessaging": false });
		const subagent = { ...makeSession({ senderId: "Worker" }), settings, taskDepth: 1 };
		await expect(
			new WriteTool(subagent).execute("peer", { path: "agent://Scout", content: "hello" }),
		).rejects.toThrow("Peer messaging is unavailable in this session.");
		const main = { ...makeSession(), settings };
		const result = await new WriteTool(main).execute("steer", { path: "agent://Scout", content: "steer" });
		expect(result.isError).toBeFalsy();
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["steer"]);
	});

	it("permits plan-mode messaging, but rejects path suffixes and empty content", async () => {
		registerPeer("Scout");
		const planMode = new WriteTool(makeSession({ planMode: true }));
		expect(
			(await planMode.execute("plan", { path: "agent://Scout", content: "from plan" })).content[0],
		).toMatchObject({ text: "Delivered to Scout." });
		await expect(planMode.execute("suffix", { path: "agent://Scout/result", content: "oops" })).rejects.toThrow(
			"JSON-path suffix",
		);
		await expect(
			new WriteTool(makeSession()).execute("empty", { path: "agent://Scout", content: "  " }),
		).rejects.toThrow("non-empty content");
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["from plan"]);
	});
});
