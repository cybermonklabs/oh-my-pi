import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { defaultSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { toolSession } from "../helpers/ucodingagen7";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { VIBE_LIFECYCLE_CUSTOM_TYPE, VIBE_LIFECYCLE_VERSION } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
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
		// A running peer's session runs a turn (`runStartedAt`), which is what a broadcast selects by.
		session: {
			runStartedAt: status === "running" ? Date.now() : undefined,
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

	it("broadcasts to running peers only: it wakes no idle peer and revives no parked agent", async () => {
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
		expect(result.isError).toBeFalsy();
		expect(result.content[0]).toMatchObject({
			type: "text",
			text: "Broadcast delivered to 1 of 1 peer(s).\n- Scout: injected\nNot sent to 1 idle peer(s), because a broadcast starts no agent: Reviewer. To resume one, message it directly.",
		});
		expect(received.get("Scout")?.map(message => message.body)).toEqual(["update"]);
		expect(received.get("Reviewer")).toEqual([]);
		expect(result.details?.message?.receipts).toEqual([{ to: "Scout", outcome: "injected" }]);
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

	/** Writes a cold parked peer's transcript under `root/` and revives it into a receiver that records its messages. */
	async function coldParkedPeer(dir: TempDir, id: string) {
		const peerFile = dir.join("root", `${id}.jsonl`);
		await Bun.write(dir.join("root.jsonl"), sessionJsonl("cold-message-root"));
		await Bun.write(
			peerFile,
			sessionJsonl(`cold-message-${id}`, [
				{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
			]),
		);
		const messages: IrcMessage[] = [];
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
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
		return { peerFile, messages };
	}

	it("delivers a write to the cold parked peer of that exact id, not to a live peer that matches ignoring case", async () => {
		using dir = TempDir.createSync("@omp-cold-agent-message-");
		const parked = await coldParkedPeer(dir, "older7");
		registerPeer("Older7");
		registerPeer("Sender");
		try {
			const tool = new WriteTool({
				...makeSession({ senderId: "Sender" }),
				cwd: dir.path(),
				taskDepth: 1,
				getSessionFile: () => dir.join("root", "Sender.jsonl"),
			});
			const result = await tool.execute("cold-exact", { path: "agent://older7", content: "report status" });
			expect(result.content).toEqual([{ type: "text", text: "Queued for older7 (was parked; revived)." }]);
			expect(registry.get("older7")?.sessionFile).toBe(parked.peerFile);
			expect(parked.messages).toMatchObject([{ from: "Sender", to: "older7", body: "report status" }]);
			expect(received.get("Older7")).toEqual([]);
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	it("delivers the first write of a subagent without a transcript to a cold parked peer of the persisted main session", async () => {
		using dir = TempDir.createSync("@omp-cold-agent-message-");
		const parked = await coldParkedPeer(dir, "Older7");
		registry.unregister("Main");
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: null,
			sessionFile: dir.join("root.jsonl"),
		});
		registerPeer("Sender");
		try {
			const session: ToolSession = { ...makeSession({ senderId: "Sender" }), cwd: dir.path(), taskDepth: 1 };
			expect(session.getSessionFile()).toBeNull();
			const result = await new WriteTool(session).execute("cold-in-memory", {
				path: "agent://Older7",
				content: "report status",
			});
			expect(result.content).toEqual([{ type: "text", text: "Queued for Older7 (was parked; revived)." }]);
			expect(registry.get("Older7")?.sessionFile).toBe(parked.peerFile);
			expect(parked.messages).toMatchObject([{ from: "Sender", to: "Older7", body: "report status" }]);
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	/**
	 * A root session `root.jsonl` of the main agent, its ended helper `root/<helperId>.jsonl`, and two more
	 * transcripts, `root/Other.jsonl` and `root/Other/Deep.jsonl`, that only a scan of the whole tree registers.
	 * `rootEntries` are the root's records, on disk and in the main session's memory.
	 */
	async function rootWithEndedHelper(
		dir: TempDir,
		rootEntries: Array<{ id: string; type: string; [key: string]: unknown }> = [],
		helperId = "Helper",
	) {
		const rootFile = dir.join("root.jsonl");
		const init = [
			{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
		];
		const parked = await coldParkedPeer(dir, helperId);
		await Bun.write(rootFile, sessionJsonl("root-child-root", rootEntries));
		await Bun.write(dir.join("root", "Other.jsonl"), sessionJsonl("root-child-other", init));
		await Bun.write(dir.join("root", "Other", "Deep.jsonl"), sessionJsonl("root-child-deep", init));
		registry.unregister("Main");
		registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, sessionFile: rootFile });
		const tool = new WriteTool({
			...makeSession(),
			cwd: dir.path(),
			getSessionFile: () => rootFile,
			sessionManager: { getEntries: () => rootEntries } as unknown as ToolSession["sessionManager"],
		});
		return { ...parked, tool };
	}

	it("finds the root session's ended helper by its own transcript, without reading the rest of the tree", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		const { tool, peerFile, messages } = await rootWithEndedHelper(dir);
		try {
			const result = await tool.execute("root-child", { path: "agent://Helper", content: "go on" });
			expect(result.content).toEqual([{ type: "text", text: "Queued for Helper (was parked; revived)." }]);
			expect(registry.get("Helper")?.sessionFile).toBe(peerFile);
			expect(messages).toMatchObject([{ from: "Main", to: "Helper", body: "go on" }]);
			// No scan of the tree ran: the transcripts beside the helper's and under it stay unregistered.
			expect(registry.get("Other")).toBeUndefined();
			expect(registry.get("Deep")).toBeUndefined();
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	// On a case-sensitive filesystem (Linux) this is a control. On one that ignores case (macOS and Windows by
	// default), `root/worker.jsonl` opens the live agent's `root/Worker.jsonl`: a lookup that trusted that open
	// registered and revived a second agent on the same transcript, and the live agent got nothing.
	it("delivers a message to a miscased name to the live agent of that name, with one ref on its transcript", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		const { tool, peerFile, messages } = await rootWithEndedHelper(dir, [], "Worker");
		const live: IrcMessage[] = [];
		received.set("Worker", live);
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: "Main",
			status: "running",
			sessionFile: peerFile,
			session: {
				deliverIrcMessage: async (message: IrcMessage) => {
					live.push(message);
					return "injected";
				},
			} as AgentSession,
		});
		try {
			const result = await tool.execute("miscased", { path: "agent://worker", content: "go on" });
			expect(result.content).toEqual([{ type: "text", text: "Delivered to Worker." }]);
			expect(live).toMatchObject([{ from: "Main", to: "Worker", body: "go on" }]);
			expect(messages).toEqual([]);
			expect(registry.get("worker")).toBeUndefined();
			expect(registry.list().filter(ref => ref.sessionFile?.toLowerCase() === peerFile.toLowerCase())).toHaveLength(
				1,
			);
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	/** A live agent `id` of the root's tree that records the messages it takes, with its transcript under `root/`. */
	async function liveTreeAgent(dir: TempDir, id: string, kind: "main" | "sub" = "sub") {
		const sessionFile = kind === "main" ? dir.join("root.jsonl") : dir.join("root", `${id}.jsonl`);
		if (kind === "sub") await Bun.write(sessionFile, sessionJsonl(`live-${id}`));
		const messages: IrcMessage[] = [];
		registry.unregister(id);
		registry.register({
			id,
			displayName: id,
			kind,
			...(kind === "sub" ? { parentId: "Main" } : {}),
			status: "running",
			sessionFile,
			session: {
				deliverIrcMessage: async (message: IrcMessage) => {
					messages.push(message);
					return "injected";
				},
			} as AgentSession,
		});
		return messages;
	}

	it("delivers a miscased name to the one live agent it matches, without a scan of the tree", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		const { tool, messages } = await rootWithEndedHelper(dir);
		const live = await liveTreeAgent(dir, "Worker");
		try {
			const result = await tool.execute("miscased-live", { path: "agent://worker", content: "go on" });
			expect(result.content).toEqual([{ type: "text", text: "Delivered to Worker." }]);
			expect(live).toMatchObject([{ from: "Main", to: "Worker", body: "go on" }]);
			expect(messages).toEqual([]);
			// No scan of the tree ran: the transcripts only a scan registers stay unregistered.
			expect(registry.get("Other")).toBeUndefined();
			expect(registry.get("Deep")).toBeUndefined();
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	it("delivers a subagent's messages to main, MAIN and parent to the main session, without a scan of the tree", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		await rootWithEndedHelper(dir);
		const main = await liveTreeAgent(dir, "Main", "main");
		await liveTreeAgent(dir, "Sender");
		const tool = new WriteTool({
			...makeSession({ senderId: "Sender" }),
			cwd: dir.path(),
			taskDepth: 1,
			getSessionFile: () => dir.join("root", "Sender.jsonl"),
		});
		try {
			for (const name of ["main", "MAIN", "parent"]) {
				const result = await tool.execute(`to-${name}`, { path: `agent://${name}`, content: `via ${name}` });
				expect(result.content).toEqual([{ type: "text", text: "Delivered to Main." }]);
			}
			expect(main.map(message => [message.from, message.to, message.body])).toEqual([
				["Sender", "Main", "via main"],
				["Sender", "Main", "via MAIN"],
				["Sender", "Main", "via parent"],
			]);
			expect(registry.get("Other")).toBeUndefined();
			expect(registry.get("Deep")).toBeUndefined();
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	// Only where `worker.jsonl` and `Worker.jsonl` are two files, as on Linux; where the filesystem ignores case the
	// live agent's transcript takes the name, which the miscased test above covers.
	it.skipIf(process.platform === "darwin" || process.platform === "win32")(
		"leaves a miscased name to the stored transcript of exactly that name, not to the live agent it matches",
		async () => {
			using dir = TempDir.createSync("@omp-root-child-message-");
			const { tool, peerFile, messages } = await rootWithEndedHelper(dir, [], "worker");
			const live = await liveTreeAgent(dir, "Worker");
			try {
				const result = await tool.execute("exact-stored", { path: "agent://worker", content: "go on" });
				expect(result.content).toEqual([{ type: "text", text: "Queued for worker (was parked; revived)." }]);
				expect(registry.get("worker")?.sessionFile).toBe(peerFile);
				expect(messages).toMatchObject([{ from: "Main", to: "worker", body: "go on" }]);
				expect(live).toEqual([]);
			} finally {
				await AgentLifecycleManager.global().dispose();
			}
		},
	);

	it("leaves a Vibe child of the root session to the scan, which keeps it out of the roster", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		const spawn = {
			type: "custom",
			id: "vibe-spawn",
			customType: VIBE_LIFECYCLE_CUSTOM_TYPE,
			data: {
				version: VIBE_LIFECYCLE_VERSION,
				action: "spawn",
				id: "Helper",
				ownerId: "Main",
				parentSessionId: "root-child-root",
				cli: "fast",
				agent: "sonic",
				childSessionFile: "Helper.jsonl",
				createdAt: 1,
			},
		};
		const { tool, messages } = await rootWithEndedHelper(dir, [spawn]);
		try {
			const result = await tool.execute("vibe-child", { path: "agent://Helper", content: "go on" });
			expect(result.isError).toBeTrue();
			expect(registry.get("Helper")).toBeUndefined();
			expect(messages).toEqual([]);
			// The scan ran instead: it registered the tree's other transcripts.
			expect(registry.get("Other")).toBeDefined();
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	it("leaves a helper's message to the root's ended helper to the scan on a file store, with the main session live on this thread", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		const { peerFile, messages } = await rootWithEndedHelper(dir);
		// The main session is live on this thread over the root's file. A file store's scan reads the root's records
		// from the file, not from the live session, so a helper's lookup does not take them from it either.
		registry.unregister("Main");
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: {
				sessionManager: {
					getSessionFile: () => dir.join("root.jsonl"),
					getStorage: () => defaultSessionStorage(),
					getEntriesView: () => [],
				},
			} as never,
			sessionFile: dir.join("root.jsonl"),
		});
		registerPeer("Sender");
		try {
			const tool = new WriteTool({
				...makeSession({ senderId: "Sender" }),
				cwd: dir.path(),
				taskDepth: 1,
				getSessionFile: () => dir.join("root", "Sender.jsonl"),
			});
			const result = await tool.execute("file-store", { path: "agent://Helper", content: "go on" });
			expect(result.content).toEqual([{ type: "text", text: "Queued for Helper (was parked; revived)." }]);
			expect(registry.get("Helper")?.sessionFile).toBe(peerFile);
			expect(messages).toMatchObject([{ from: "Sender", to: "Helper", body: "go on" }]);
			// The scan ran: it registered the tree's other transcripts.
			expect(registry.get("Other")).toBeDefined();
		} finally {
			await AgentLifecycleManager.global().dispose();
		}
	});

	it("revives a parked helper already registered in the caller's tree without scanning the tree", async () => {
		using dir = TempDir.createSync("@omp-root-child-message-");
		const { tool, peerFile, messages } = await rootWithEndedHelper(dir);
		registry.register({
			id: "Helper",
			displayName: "Helper",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: peerFile,
			status: "parked",
		});
		try {
			const result = await tool.execute("registered", { path: "agent://Helper", content: "go on" });
			expect(result.content).toEqual([{ type: "text", text: "Queued for Helper (was parked; revived)." }]);
			expect(messages).toMatchObject([{ from: "Main", to: "Helper", body: "go on" }]);
			expect(registry.get("Other")).toBeUndefined();
		} finally {
			await AgentLifecycleManager.global().dispose();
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
			expect(IrcBus.global().unansweredSends("Main", 0)).toMatchObject([{ to: "Queued" }]);
			expect(IrcBus.global().take("Queued")).toMatchObject({ from: "Main", to: "Queued", body: "use v2" });
		} finally {
			start.resolve("done");
			await manager.dispose();
		}
	});

	/** One recipient form; ids under `cold` have a parked transcript in the caller's tree that nothing registered. */
	interface RoutingCase {
		cold: string[];
		/** Ids another root's scan already registered as parked refs. */
		foreign?: string[];
		/** Ids registered as live peers. */
		live?: string[];
		/** Id of a spawn of the sender's that has not started yet. */
		starting?: string;
		from?: "Main";
		to: string;
		/** Who got the message: `own:<id>`, `foreign:<id>`, `live:<id>`, `alias` (the main session), `held:<id>`. */
		expected: string[];
	}

	const routingCases: Record<string, RoutingCase> = {
		"a cold parked exact id": { cold: ["Older7"], to: "Older7", expected: ["own:Older7"] },
		"a cold parked id named ignoring case": { cold: ["Older7"], to: "older7", expected: ["own:Older7"] },
		"a cold parked exact id beside a live peer matching ignoring case": {
			cold: ["older7"],
			live: ["Older7"],
			to: "older7",
			expected: ["own:older7"],
		},
		"an exact id another root registered parked": {
			cold: ["Older7"],
			foreign: ["Older7"],
			to: "Older7",
			expected: ["own:Older7"],
		},
		"parent, with a cold parked agent of that exact id": { cold: ["parent"], to: "parent", expected: ["own:parent"] },
		"parent, with no agent of that exact id": { cold: ["Older7"], to: "parent", expected: ["alias"] },
		"a live exact id that also has a parked transcript": {
			cold: ["Older7"],
			live: ["Older7"],
			to: "Older7",
			expected: ["live:Older7"],
		},
		"a spawn that has not started yet": {
			cold: ["Older7"],
			starting: "Queued",
			to: "Queued",
			expected: ["held:Queued"],
		},
		"all, from the main session": {
			cold: ["Older7"],
			live: ["Scout"],
			from: "Main",
			to: "all",
			expected: ["live:Scout"],
		},
		"a miss": { cold: ["Older7"], to: "Missing", expected: [] },
	};

	const routingRows = Object.entries(routingCases).flatMap(([name, row]) =>
		(["with a transcript", "without a transcript"] as const).flatMap(sender =>
			[true, false].map(eager => ({ name, row, sender, eager })),
		),
	);

	// v19.9.0 scanned the caller's tree when a subagent started (`eager`). Each form must reach the same agent
	// without that scan, from a sender with its own transcript and from one without (the main session's tree).
	it.each(routingRows)(
		"routes $name from a sender $sender as the startup scan would (eager scan: $eager)",
		async ({ row, sender, eager }) => {
			using dir = TempDir.createSync("@omp-agent-routing-");
			const root = dir.join("root.jsonl");
			const foreignRoot = dir.join("foreign.jsonl");
			await Bun.write(root, sessionJsonl("routing-root"));
			await Bun.write(foreignRoot, sessionJsonl("routing-foreign"));
			const childLines = [
				{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
			];
			for (const id of row.cold) await Bun.write(dir.join("root", `${id}.jsonl`), sessionJsonl(id, childLines));
			for (const id of row.foreign ?? []) {
				await Bun.write(dir.join("foreign", `${id}.jsonl`), sessionJsonl(`foreign-${id}`, childLines));
			}
			const got: string[] = [];
			registry.unregister("Main");
			registry.register({
				id: "Main",
				displayName: "Main",
				kind: "main",
				sessionFile: root,
				session: {
					deliverIrcMessage: async () => {
						got.push("alias");
						return "injected";
					},
				} as unknown as AgentSession,
			});
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.setPersistedSubagentReviverFactory(
				async ref => async () =>
					({
						deliverIrcMessage: async () => {
							const file = ref.sessionFile ?? "";
							got.push(`${file.startsWith(dir.join("root")) ? "own" : "foreign"}:${ref.id}`);
							return "woken";
						},
						dispose: async () => {},
					}) as unknown as AgentSession,
				() => 0,
			);
			const manager = new AsyncJobManager({});
			const start = Promise.withResolvers<string>();
			try {
				if (row.foreign) await ensurePersistedRoster(registry, foreignRoot);
				for (const id of [...(row.live ?? []), ...(row.from ? [] : ["Sender"])]) {
					registry.register({
						id,
						displayName: id,
						kind: "sub",
						parentId: "Main",
						status: "running",
						session: {
							runStartedAt: Date.now(),
							deliverIrcMessage: async () => {
								got.push(`live:${id}`);
								return "injected";
							},
						} as unknown as AgentSession,
					});
				}
				if (row.starting) {
					manager.register("task", row.starting, async () => start.promise, {
						id: row.starting,
						agentId: row.starting,
						ownerId: "Sender",
						queued: true,
					});
				}
				if (eager) await ensurePersistedRoster(registry, root);
				const senderId = row.from ?? "Sender";
				const senderFile = row.from ? root : dir.join("root", `${senderId}.jsonl`);
				const session: ToolSession = {
					...makeSession({ senderId }),
					cwd: dir.path(),
					taskDepth: row.from ? 0 : 1,
					getSessionFile: () => (sender === "with a transcript" ? senderFile : null),
					asyncJobManager: manager,
				};
				await new WriteTool(session).execute("routing", { path: `agent://${row.to}`, content: "fixture message" });
				if (row.starting && IrcBus.global().take(row.starting)) got.push(`held:${row.starting}`);
				expect(got).toEqual(row.expected);
			} finally {
				start.resolve("done");
				await manager.dispose();
				await lifecycle.dispose();
			}
		},
	);

	it.each([true, false])(
		"resolves a model control's target as the startup scan would (eager scan: %p)",
		async eager => {
			using dir = TempDir.createSync("@omp-agent-control-");
			const root = dir.join("root.jsonl");
			await Bun.write(root, sessionJsonl("control-root"));
			await Bun.write(
				dir.join("root", "older7.jsonl"),
				sessionJsonl("control-older7", [
					{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
				]),
			);
			const caller = { instanceKey: "caller" } as unknown as AgentSession;
			registry.register({
				id: "Sender",
				displayName: "Sender",
				kind: "sub",
				parentId: "Main",
				status: "running",
				session: caller,
			});
			const applied: string[] = [];
			registry.register({
				id: "Older7",
				displayName: "Older7",
				kind: "sub",
				parentId: "Sender",
				parentSessionKey: "caller",
				status: "running",
				session: {
					applyAgentModelChange: async (change: { effort?: string }) => {
						applied.push("Older7");
						return { model: "test/model", effort: change.effort };
					},
				} as unknown as AgentSession,
			});
			if (eager) await ensurePersistedRoster(registry, root);
			const session: ToolSession = {
				...makeSession({ senderId: "Sender" }),
				cwd: dir.path(),
				taskDepth: 1,
				getSessionFile: () => dir.join("root", "Sender.jsonl"),
				getAgentSession: () => caller,
				isDisposed: () => false,
			};
			const result = new WriteTool(session).execute("control", { path: "agent://older7/effort", content: "high" });
			await expect(result).rejects.toThrow("Agent older7 does not have a live session.");
			expect(applied).toEqual([]);
		},
	);

	it.each([true, false])(
		"rejects a ?progress write whose name means all only after the scan (eager scan: %p)",
		async eager => {
			using dir = TempDir.createSync("@omp-progress-all-");
			const root = dir.join("root.jsonl");
			await coldParkedPeer(dir, "all");
			registerPeer("Scout");
			try {
				if (eager) {
					await ensurePersistedRoster(registry, root);
					expect(registry.get("all")?.status).toBe("parked");
				}
				const tool = new WriteTool({ ...makeSession(), cwd: dir.path(), getSessionFile: () => root });
				const result = tool.execute("progress", { path: "agent://ALL?progress", content: "should not broadcast" });
				await expect(result).rejects.toThrow("agent://all broadcasts cannot be ?progress updates.");
				expect(received.get("Scout")).toEqual([]);
			} finally {
				await AgentLifecycleManager.global().dispose();
			}
		},
	);

	it.each([true, false])(
		"sends a ?progress note to an exact recipient the scan finds after another tree's lowercase all (eager scan: %p)",
		async eager => {
			using dir = TempDir.createSync("@omp-progress-exact-all-");
			const local = await coldParkedPeer(dir, "ALL");
			const otherRoot = dir.join("other.jsonl");
			await Bun.write(otherRoot, sessionJsonl("other-root"));
			await Bun.write(
				dir.join("other", "all.jsonl"),
				sessionJsonl("other-all", [
					{ type: "session_init", id: "init", systemPrompt: ["test"], task: "earlier work", tools: ["read"] },
				]),
			);
			const root = dir.join("root.jsonl");
			try {
				await ensurePersistedRoster(registry, otherRoot);
				expect(registry.get("all")?.status).toBe("parked");
				expect(registry.get("ALL")).toBeUndefined();
				if (eager) await ensurePersistedRoster(registry, root);
				const tool = new WriteTool({ ...makeSession(), cwd: dir.path(), getSessionFile: () => root });
				const result = await tool.execute("progress", { path: "agent://ALL?progress", content: "direct note" });
				expect(result.details?.message?.receipts).toMatchObject([{ to: "ALL", outcome: "revived" }]);
				expect(local.messages).toMatchObject([{ to: "ALL", progress: true, body: "direct note" }]);
			} finally {
				await AgentLifecycleManager.global().dispose();
			}
		},
	);

	it.each([true, false])("lists a parked peer to a sender without a transcript (eager scan: %p)", async eager => {
		using dir = TempDir.createSync("@omp-fileless-history-");
		await coldParkedPeer(dir, "OlderFilelessHistoryProbe");
		const root = dir.join("root.jsonl");
		registry.unregister("Main");
		registry.register({ id: "Main", displayName: "Main", kind: "main", sessionFile: root, session: null });
		registerPeer("Sender");
		try {
			if (eager) await ensurePersistedRoster(registry, root);
			const session: ToolSession = { ...makeSession({ senderId: "Sender" }), cwd: dir.path(), taskDepth: 1 };
			expect(session.getSessionFile()).toBeNull();
			const result = await new ReadTool(session).execute("history", { path: "history://" });
			const text = result.content.find(item => item.type === "text")?.text;
			expect(text).toContain("| OlderFilelessHistoryProbe | parked |");
		} finally {
			await AgentLifecycleManager.global().dispose();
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
