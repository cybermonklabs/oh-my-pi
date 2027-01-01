import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as recipientModule from "@oh-my-pi/pi-coding-agent/registry/message-recipient";
import { ensurePersistedRoster } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { toolSession } from "../helpers/ucodingagen7";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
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

	it("holds a message for a spawned agent that has not started yet, counting it as sent", async () => {
		const manager = new AsyncJobManager({});
		const start = Promise.withResolvers<string>();
		// The launch's address: the agent registers with it, and the held message is bound to it.
		const launch = registry.mintAddress();
		manager.register("task", "Queued", async () => start.promise, {
			id: "Queued",
			agentId: "Queued",
			agentAddress: launch,
			ownerId: "Main",
			queued: true,
		});
		const session = { ...makeSession(), asyncJobManager: manager } as ToolSession;
		try {
			const result = await new WriteTool(session).execute("early", { path: "agent://Queued", content: "use v2" });
			expect(result.isError).toBeFalsy();
			expect(IrcBus.global().unansweredSends("Main", 0)).toMatchObject([{ to: "Queued" }]);
			expect(IrcBus.global().take("Queued", undefined, launch + 1)).toBeUndefined();
			expect(IrcBus.global().take("Queued", undefined, launch)).toMatchObject({
				from: "Main",
				to: "Queued",
				body: "use v2",
			});
		} finally {
			start.resolve("done");
			await manager.dispose();
		}
	});

	it("holds no message for a spawn when the sender moves to another transcript while the name resolves", async () => {
		const manager = new AsyncJobManager({});
		const start = Promise.withResolvers<string>();
		const launch = registry.mintAddress();
		manager.register("task", "Queued", async () => start.promise, {
			id: "Queued",
			agentId: "Queued",
			agentAddress: launch,
			ownerId: "Main",
			queued: true,
		});
		// A live Main with a transcript: a switch to another conversation gives it a new address.
		registry.unregister("Main");
		const main = { instanceKey: "main" } as unknown as AgentSession;
		registry.register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: main,
			sessionFile: "/tmp/main.jsonl",
		});
		const before = registry.get("Main")?.address;
		const resolve = recipientModule.resolveMessageRecipient;
		const move = vi.spyOn(recipientModule, "resolveMessageRecipient").mockImplementation(async query => {
			const recipient = await resolve(query);
			registry.attachSession("Main", main, "/tmp/moved.jsonl", undefined, true);
			return recipient;
		});
		const session = { ...makeSession(), asyncJobManager: manager } as ToolSession;
		try {
			const result = new WriteTool(session).execute("early", { path: "agent://Queued", content: "use v2" });
			await expect(result).rejects.toThrow(
				"Main moved to another transcript before the message was sent; nothing was sent. Send it again.",
			);
			expect({
				moves: move.mock.calls.length,
				moved: registry.get("Main")?.address !== before,
				held: IrcBus.global().take("Queued", undefined, launch),
			}).toEqual({ moves: 1, moved: true, held: undefined });
		} finally {
			move.mockRestore();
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
		/** The refusal the write throws, when it reaches no agent. */
		refused?: string;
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
		"a miss": {
			cold: ["Older7"],
			to: "Missing",
			expected: [],
			refused:
				"No agent of this session is named Missing; check the subagent roster or read history:// for known peers.",
		},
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
							deliverIrcMessage: async () => {
								got.push(`live:${id}`);
								return "injected";
							},
						} as unknown as AgentSession,
					});
				}
				const launch = registry.mintAddress();
				if (row.starting) {
					manager.register("task", row.starting, async () => start.promise, {
						id: row.starting,
						agentId: row.starting,
						agentAddress: launch,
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
				const refused = await new WriteTool(session)
					.execute("routing", { path: `agent://${row.to}`, content: "fixture message" })
					.then(
						() => undefined,
						(error: Error) => error.message,
					);
				if (row.starting && IrcBus.global().take(row.starting, undefined, launch)) got.push(`held:${row.starting}`);
				expect({ got, refused }).toEqual({ got: row.expected, refused: row.refused });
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

	it("applies a model control to no agent when another agent takes the id after the target resolved", async () => {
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
		const worker = (name: string) => ({
			id: "Worker",
			displayName: "Worker",
			kind: "sub" as const,
			parentId: "Sender",
			parentSessionKey: "caller",
			status: "running" as const,
			session: {
				applyAgentModelChange: async (change: { effort?: string }) => {
					applied.push(name);
					return { model: "test/model", effort: change.effort };
				},
			} as unknown as AgentSession,
		});
		registry.register(worker("first"));
		const resolve = recipientModule.resolveMessageRecipient;
		const swap = vi.spyOn(recipientModule, "resolveMessageRecipient").mockImplementation(async query => {
			const recipient = await resolve(query);
			registry.unregister("Worker");
			registry.register(worker("second"));
			return recipient;
		});
		try {
			const session: ToolSession = {
				...makeSession({ senderId: "Sender" }),
				taskDepth: 1,
				getAgentSession: () => caller,
				isDisposed: () => false,
			};
			const result = new WriteTool(session).execute("control", { path: "agent://Worker/effort", content: "high" });
			await expect(result).rejects.toThrow("Agent Worker changed before the write could be applied.");
			expect(applied).toEqual([]);
		} finally {
			swap.mockRestore();
		}
	});

	it("applies a model control to no agent when the target moves to another transcript while the model resolves", async () => {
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
		const target = {
			applyAgentModelChange: async () => {
				applied.push("Worker");
				return { model: "test/model" };
			},
		} as unknown as AgentSession;
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			parentId: "Sender",
			parentSessionKey: "caller",
			status: "running",
			sessionFile: "/tmp/root/Worker.jsonl",
			session: target,
		});
		// Depth 0: a model control names an agent kind the caller could spawn.
		const session: ToolSession = {
			...makeSession({ senderId: "Sender" }),
			getAgentSession: () => caller,
			isDisposed: () => false,
		};
		// The settings reload the model resolution awaits is when Worker moves: the session object it runs stays.
		const reload = vi.spyOn(session.settings, "reloadFromDisk").mockImplementation(async () => {
			registry.attachSession("Worker", target, "/tmp/root/Moved.jsonl", undefined, true);
		});
		try {
			const result = new WriteTool(session).execute("control", { path: "agent://Worker/model", content: "task" });
			await expect(result).rejects.toThrow("Agent Worker changed sessions before the write could be applied.");
			expect({ reloads: reload.mock.calls.length, applied }).toEqual({ reloads: 1, applied: [] });
		} finally {
			reload.mockRestore();
		}
	});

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
