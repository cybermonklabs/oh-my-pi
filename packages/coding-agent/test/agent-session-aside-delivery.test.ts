import { afterEach, beforeEach, describe, expect, it, mock as bunMock, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type SessionStorageWriter } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const slowCall: MockHandler = { content: [{ type: "toolCall", name: "slow", arguments: {} }] };

/** A model call that signals `started`, then streams until aborted. */
function stall(started: PromiseWithResolvers<void>, content = "working"): MockHandler {
	return () => {
		started.resolve();
		return { content: [content], delayMs: 60_000 };
	};
}

function testSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, ...overrides });
	settings.setModelRole("default", "openai/gpt-test");
	return settings;
}

function createSlowTool() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const state = { abortSeen: false };
	const tool: AgentTool = {
		name: "slow",
		label: "Slow",
		description: "Blocks until released",
		parameters: type({}),
		execute: async (_id, _params, signal) => {
			started.resolve();
			signal?.addEventListener("abort", () => {
				state.abortSeen = true;
			});
			await release.promise;
			return { content: [{ type: "text", text: "SLOW_DONE" }] };
		},
	};
	return { tool, started, release, state };
}

/** Holds image normalization (every aside awaits it) until released. */
function holdNormalize() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		started.resolve();
		await release.promise;
		return images;
	});
	return { started, release };
}

function extAside(content: string, display = false) {
	return { customType: "ext-aside", content, display, attribution: "agent" as const };
}

function sent(mock: MockModel, index: number): string {
	return JSON.stringify(mock.calls.at(index)?.context.messages);
}

function transcriptCount(session: AgentSession, text: string): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(text)).length;
}

function ircMessage(id: string, from: string, to: string, body: string): IrcMessage {
	return { id, from, to, body, ts: Date.now() };
}

function bridgeHost(overrides: Partial<IrcBridgeHost> = {}): IrcBridgeHost {
	return {
		agent: {} as Agent,
		sessionManager: {} as SessionManager,
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {},
		recordIdle: ({ make, save }) => {
			make?.();
			save?.();
		},
		...overrides,
	};
}

const userAside = (text: string): AgentMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	attribution: "user",
	timestamp: Date.now(),
});

const peerWake: AgentMessage = {
	role: "custom",
	customType: "irc:incoming",
	content: "peer ping",
	display: true,
	details: { id: "w1", from: "peer", message: "peer ping" },
	attribution: "agent",
	timestamp: Date.now(),
};

function llmText(message: Context["messages"][number]): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The model call delivering `text` carries it with `m1` expanded, right after the only notice announcing `m1`. */
function expectAnnouncedMention(calls: readonly { context: Context }[], text: string): void {
	expect(calls.length).toBe(2);
	const texts = calls[1]!.context.messages.map(llmText);
	const messageIndex = texts.findIndex(candidate => candidate.startsWith(`${text} <MDL id="1" agent="m1"`));
	const noticeIndexes = texts.flatMap((candidate, index) => (candidate.includes("Now available:") ? [index] : []));
	expect(messageIndex).toBeGreaterThan(-1);
	expect(noticeIndexes).toEqual([messageIndex - 1]);
	expect(texts[messageIndex - 1]).toContain("`m1`");
	expect(texts.join("\n")).not.toContain("^openai/gpt-test");
}

/** The content of every custom entry `manager` writes to its transcript from now on, one JSON text per entry. */
function customEntryTexts(manager: SessionManager): () => string[] {
	const texts: string[] = [];
	const append = manager.appendCustomMessageEntry.bind(manager);
	spyOn(manager, "appendCustomMessageEntry").mockImplementation(
		(...args: Parameters<SessionManager["appendCustomMessageEntry"]>) => {
			texts.push(JSON.stringify(args[1]));
			return append(...args);
		},
	);
	return () => [...texts];
}

/** The entries among `texts` that hold the job result's text. */
function resultEntries(texts: string[]): string[] {
	return texts.filter(text => text.includes("BUILD_RESULT_TEXT"));
}

/** A journal on disk that counts each write of a text holding `marker` and, when `refuses`, refuses it. */
class RefusingJournal extends FileSessionStorage {
	attempts = 0;
	readonly failure = new Error("fixture refused the result publication");

	constructor(
		readonly marker: string,
		readonly refuses: boolean,
	) {
		super();
	}

	#check(body: string): void {
		if (!body.includes(this.marker)) return;
		this.attempts++;
		if (this.refuses) throw this.failure;
	}

	override writeTextSync(...args: Parameters<FileSessionStorage["writeTextSync"]>): void {
		this.#check(args[1]);
		super.writeTextSync(...args);
	}

	override async writeTextAtomic(...args: Parameters<FileSessionStorage["writeTextAtomic"]>): Promise<void> {
		this.#check(args[1]);
		await super.writeTextAtomic(...args);
	}

	override async writeText(...args: Parameters<FileSessionStorage["writeText"]>): Promise<void> {
		this.#check(args[1]);
		await super.writeText(...args);
	}

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>): SessionStorageWriter {
		const writer = super.openWriter(...args);
		const append = writer.append.bind(writer);
		writer.append = async line => {
			this.#check(line);
			await append(line);
		};
		const appendSync = writer.appendSync?.bind(writer);
		if (appendSync) {
			writer.appendSync = line => {
				this.#check(line);
				appendSync(line);
			};
		}
		return writer;
	}
}

describe("AgentSession aside delivery", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-aside-delivery-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
		bunMock.restore();
	});

	interface SessionSetup {
		responses?: MockHandler[];
		tools?: AgentTool[];
		settings?: Settings;
		config?: Partial<AgentSessionConfig>;
	}

	/** Model calls follow `responses`, then answer "ok". */
	function createSession({ responses = [], tools = [], settings = testSettings(), config }: SessionSetup = {}) {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses, handler: { content: ["ok"] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			...config,
		});
		session = created;
		return { session: created, mock, agent };
	}

	async function createTargetSessionFile(sessionDir: string): Promise<string> {
		const target = SessionManager.create(tempDir.path(), sessionDir);
		target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
		await target.ensureOnDisk();
		const file = target.getSessionFile();
		if (!file) throw new Error("Expected target session file");
		await target.close();
		return file;
	}

	const asideVia: Record<string, (session: AgentSession) => Promise<unknown>> = {
		sendCustomMessage: s => s.sendCustomMessage(extAside("MID_RUN_ASIDE"), { deliverAs: "aside" }),
		sendUserMessage: s => s.sendUserMessage("MID_RUN_ASIDE", { deliverAs: "aside" }),
		// prompt()'s internal isStreaming re-check (the race sendUserMessage hands it) must keep the
		// caller's aside intent instead of degrading it into a tool-aborting steer.
		"prompt({ streamingBehavior: 'aside' })": s =>
			s.prompt("MID_RUN_ASIDE", { expandPromptTemplates: false, streamingBehavior: "aside" }),
	};
	it.each(Object.keys(asideVia))(
		"an aside delivered mid-run via %s neither aborts the in-flight tool nor drains agent-core queues",
		async via => {
			const slow = createSlowTool();
			const { session, mock } = createSession({ responses: [slowCall], tools: [slow.tool] });
			const run = session.prompt("go");
			await slow.started.promise;
			await asideVia[via]!(session);

			expect(slow.state.abortSeen).toBe(false);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(session.agent.peekSteeringQueue()).toHaveLength(0);
			expect(session.agent.peekFollowUpQueue()).toHaveLength(0);

			slow.release.resolve();
			await run;
			await session.waitForIdle();
			expect(sent(mock, 1)).toContain("SLOW_DONE");
			expect(sent(mock, 1)).toContain("MID_RUN_ASIDE");
			expect(transcriptCount(session, "MID_RUN_ASIDE")).toBe(1);
		},
	);

	it.each([false, true])(
		"a user aside ends an owned-job wait without consuming the later job result (agent registry: %s)",
		async withRegistry => {
			const nextCall = Promise.withResolvers<void>();
			const waitStarted = Promise.withResolvers<void>();
			const job = Promise.withResolvers<string>();
			const manager: AsyncJobManagerApi = new AsyncJobManager({});
			const settings = testSettings({ "launch.enabled": false });
			const wait = new WaitTool({
				cwd: tempDir.path(),
				settings,
				asyncJobManager: manager,
				getAgentId: () => "Main",
				...(withRegistry ? { agentRegistry: AgentRegistry.global() } : {}),
			} as ToolSession);
			const { session, mock } = createSession({
				responses: [
					{ content: [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }] },
					() => {
						nextCall.resolve();
						return { content: ["Acknowledged."] };
					},
				],
				tools: [wait as unknown as AgentTool],
				settings,
				config: { agentId: "Main", asyncJobManager: manager },
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			await session.deliverIrcMessage(ircMessage("parked-peer", "Peer", "Main", "deferred wake"));
			await setImmediate();
			session.subscribe(event => {
				if (event.type === "tool_execution_start" && event.toolName === "wait") waitStarted.resolve();
			});
			manager.register("bash", "pending", () => job.promise, { ownerId: "Main" });
			const run = session.prompt("go");
			try {
				await waitStarted.promise;
				await Bun.sleep(450);
				expect(mock.calls).toHaveLength(1);
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
				await session.sendUserMessage("ASIDE_DURING_WAIT", { deliverAs: "aside" });
				const timer = setTimeout(() => nextCall.reject(new Error("Aside remained behind the pending wait")), 1_500);
				try {
					await nextCall.promise;
				} finally {
					clearTimeout(timer);
				}
				expect(sent(mock, 1)).toContain("ASIDE_DURING_WAIT");
				expect(sent(mock, 1)).toContain("Wait interrupted by message.");
				expect(sent(mock, 1)).not.toContain("deferred wake");
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
			} finally {
				job.resolve("JOB_RESULT_AFTER_ASIDE");
				await run;
				await session.waitForRunEnd();
			}
			expect(
				session.agent.state.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes("ASIDE_DURING_WAIT"),
				),
			).toHaveLength(1);
			expect(sent(mock, -1)).toContain("JOB_RESULT_AFTER_ASIDE");
			expect(transcriptCount(session, "JOB_RESULT_AFTER_ASIDE")).toBe(1);
			await session.setWorkPoolYieldItems([]);
			await session.waitForIdle();
			expect(sent(mock, -1)).toContain("deferred wake");
		},
	);

	it("runs a prompt sent during an IRC wake turn as the next turn instead of failing busy", async () => {
		const wakeStarted = Promise.withResolvers<void>();
		const wakeReply = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [
				async () => {
					wakeStarted.resolve();
					await wakeReply.promise;
					return { content: ["wake reply"] };
				},
				{ content: ["prompt reply"] },
			],
			config: { agentId: "Main" },
		});
		await session.deliverIrcMessage(ircMessage("wake-1", "Peer", "Main", "PING_FROM_PEER"));
		await wakeStarted.promise;
		expect(session.isStreaming).toBe(true);
		// No streaming behavior: the caller asked for a turn of its own, which the agent-started run must not refuse.
		const prompted = session.prompt("CLIENT_PROMPT");
		wakeReply.resolve();
		expect(await prompted).toBe(true);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 0)).toContain("PING_FROM_PEER");
		expect(sent(mock, 0)).not.toContain("CLIENT_PROMPT");
		expect(sent(mock, 1)).toContain("CLIENT_PROMPT");
	});

	it("a user aside stranded past run completion resumes as a wake turn carrying the user text", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started), { content: ["peer reply"] }] });
		let observedRecords: unknown[] | undefined;
		session.setIrcWakeTurnObserver(records => {
			observedRecords = records;
			return undefined;
		});

		const run = session.prompt("go");
		await started.promise;
		await session.sendUserMessage("STRANDED_USER_ASIDE", { deliverAs: "aside" });
		// A non-user abort does not suppress auto-resume like Esc does; it skips the loop's final
		// aside poll, stranding the aside with no loop left to drain it.
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});

		expect(JSON.stringify(observedRecords)).toContain("STRANDED_USER_ASIDE");
		expect(
			session.agent.state.messages.some(
				message => message.role === "user" && JSON.stringify(message.content).includes("STRANDED_USER_ASIDE"),
			),
		).toBe(true);
		expect(mock.calls.length).toBe(2);
	});

	it("an idle session receiving an aside starts a turn", async () => {
		const { session, mock } = createSession();
		const startedTurn = await session.sendCustomMessage(extAside("IDLE_ASIDE_BODY"), { deliverAs: "aside" });
		await session.waitForIdle();

		expect(startedTurn).toBe(true);
		expect(mock.calls).toHaveLength(1);
		expect(sent(mock, 0)).toContain("IDLE_ASIDE_BODY");
	});

	// #21768: a kept-alive subagent's agent-initiated turn ran unobserved, so its result never reached the parent.
	it("an agent-initiated turn on an idle session is observed until it ends", async () => {
		const { session } = createSession();
		const events: string[] = [];
		session.setIrcWakeTurnObserver(records => {
			events.push(`start:${JSON.stringify(records).includes("ADVISOR_NOTE")}`);
			return async () => {
				events.push("finish");
			};
		});
		await session.sendCustomMessage(extAside("ADVISOR_NOTE"), { triggerTurn: true });
		await session.waitForIdle();
		await session.waitForTurnObservations();

		expect(events).toEqual(["start:true", "finish"]);
	});

	it("two asides sent back to back to an idle session both reach the model, in order", async () => {
		const { session, mock } = createSession();
		await Promise.all([
			session.sendCustomMessage(extAside("FIRST_ASIDE", true), { deliverAs: "aside", triggerTurn: true }),
			session.sendCustomMessage(extAside("SECOND_ASIDE", true), { deliverAs: "aside", triggerTurn: true }),
		]);
		await session.waitForIdle();

		const last = sent(mock, -1);
		expect(last).toContain("SECOND_ASIDE");
		expect(last.indexOf("FIRST_ASIDE")).toBeGreaterThan(-1);
		expect(last.indexOf("FIRST_ASIDE")).toBeLessThan(last.indexOf("SECOND_ASIDE"));
		const persisted = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message")
			.map(entry => entry.content);
		expect(persisted).toEqual(["FIRST_ASIDE", "SECOND_ASIDE"]);
	});

	it.each([
		["newSession", (s: AgentSession, _target: string) => s.newSession()],
		["switchSession", (s: AgentSession, target: string) => s.switchSession(target)],
	] as const)("a stranded aside queued during an aborted turn does not leak across %s", async (_name, transition) => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [stall(started)],
			config: { sessionManager: SessionManager.create(tempDir.path(), sessionDir) },
		});
		const run = session.prompt("go");
		await started.promise;
		await session.sendUserMessage("LEAK_CANDIDATE_ASIDE", { deliverAs: "aside" });

		// The transition aborts the run, skipping the loop's final aside poll; uncleared, the aside
		// would flush into the new transcript at the next prompt.
		expect(await transition(session, targetFile)).toBe(true);
		await run.catch(() => {});
		await session.waitForIdle();
		expect(transcriptCount(session, "LEAK_CANDIDATE_ASIDE")).toBe(0);

		await session.prompt("ping");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).not.toContain("LEAK_CANDIDATE_ASIDE");
	});

	it("#queueCustomMessage resumes a stranded aside instead of leaving it queued with no loop to drain it", async () => {
		// The run can settle while #queueCustomMessage awaits normalization; promptCustomMessage's
		// queueOnly path on an idle session hits the same code and must wake the aside itself.
		const { session, mock } = createSession();
		let observedRecords: unknown[] | undefined;
		session.setIrcWakeTurnObserver(records => {
			observedRecords = records;
			return undefined;
		});

		await session.promptCustomMessage(extAside("SETTLED_RACE_ASIDE"), {
			streamingBehavior: "aside",
			queueOnly: true,
		});
		await session.waitForIdle();

		expect(JSON.stringify(observedRecords)).toContain("SETTLED_RACE_ASIDE");
		expect(mock.calls).toHaveLength(1);
		expect(sent(mock, 0)).toContain("SETTLED_RACE_ASIDE");
	});

	it("sendCustomMessage(deliverAs: 'aside') folds into context instead of starting a turn after a user interrupt", async () => {
		// A user Esc that settled the run (possibly while normalization ran) must not be undone by
		// a fresh autonomous turn.
		const slow = createSlowTool();
		const { session, mock } = createSession({ responses: [slowCall], tools: [slow.tool] });
		const run = session.prompt("go");
		await slow.started.promise;
		slow.release.resolve();
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		await session.waitForIdle();
		const callsBefore = mock.calls.length;

		const dispatched = await session.sendCustomMessage(extAside("SUPPRESSED_ASIDE"), { deliverAs: "aside" });

		expect(dispatched).toBe(false);
		expect(mock.calls).toHaveLength(callsBefore);
		expect(transcriptCount(session, "SUPPRESSED_ASIDE")).toBe(1);
	});

	it("an idle aside starts a turn after an interrupt delivered the queued steer, until the user stops a run again", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const laterStarted = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [
				stall(firstStarted),
				{ content: ["steer answered"] },
				{ content: ["aside answered"] },
				stall(laterStarted),
			],
		});
		const run = session.prompt("go");
		await firstStarted.promise;
		await session.steer("QUEUED_STEER");
		await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		await run;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("QUEUED_STEER");

		await session.sendCustomMessage(extAside("WAKE_ASIDE"), { deliverAs: "aside", triggerTurn: false });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(3);
		expect(sent(mock, 2)).toContain("WAKE_ASIDE");
		expect(transcriptCount(session, "WAKE_ASIDE")).toBe(1);

		const stopped = session.prompt("more");
		await laterStarted.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		await stopped;
		await session.sendCustomMessage(extAside("STOPPED_ASIDE"), { deliverAs: "aside", triggerTurn: false });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(4);
		expect(transcriptCount(session, "STOPPED_ASIDE")).toBe(1);
	});

	it("sendCustomMessage(deliverAs: 'aside') reports false when the agent-initiated turn never dispatches", async () => {
		// An abort racing the usage-aware preflight returns before agent.prompt; callers treating the
		// boolean as proof of dispatched work (RPC's hasAgentMessageTask gate) must see false.
		const { session, mock } = createSession();
		const dispatched = session.sendCustomMessage(extAside("PREFLIGHT_RACE_ASIDE"), { deliverAs: "aside" });
		// isStreaming flips synchronously with the preflight's abort-controller registration; abort
		// lands inside the preflight's first await.
		while (!session.isStreaming) await Promise.resolve();
		await session.abort({ reason: "internal" });

		expect(await dispatched).toBe(false);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
	});

	it("marks parent IRC but not peer IRC across idle wake and plan-mode persistence", async () => {
		const manager = SessionManager.inMemory();
		const wakeRecords: AgentMessage[] = [];
		const appended: AgentMessage[] = [];
		let planMode = false;
		const irc = new IrcBridge(
			bridgeHost({
				agent: { appendMessage: (message: AgentMessage) => appended.push(message) } as unknown as Agent,
				sessionManager: manager,
				planModeEnabled: () => planMode,
				wakeForIrc: records => wakeRecords.push(...records),
			}),
		);
		const registry = AgentRegistry.global();
		const recipient = "ParentMarkerRecipient";
		registry.register({
			id: recipient,
			displayName: "task",
			kind: "sub",
			parentId: "ParentMarkerSender",
			session: null,
		});
		try {
			await irc.deliver(ircMessage("parent-wake", "ParentMarkerSender", recipient, "parent assignment"));
			await irc.deliver(ircMessage("peer-wake", "PeerMarkerSender", recipient, "peer note"));
			expect(wakeRecords[0]).toMatchObject({
				customType: "irc:incoming",
				details: { from: "ParentMarkerSender", fromParent: true },
			});
			const peer = wakeRecords[1];
			if (peer?.role !== "custom") throw new Error("Expected peer IRC wake record");
			expect(peer).toMatchObject({ customType: "irc:incoming", details: { from: "PeerMarkerSender" } });
			expect(peer.details).not.toHaveProperty("fromParent");

			planMode = true;
			await irc.deliver(ircMessage("parent-plan", "ParentMarkerSender", recipient, "plan-mode parent assignment"));
			expect(appended).toHaveLength(1);
			expect(manager.getBranch().find(entry => entry.type === "custom_message")).toMatchObject({
				customType: "irc:incoming",
				details: { from: "ParentMarkerSender", fromParent: true },
			});
		} finally {
			registry.unregister(recipient);
		}
	});

	it("IrcBridge.restorePending merges a rolled-back snapshot ahead of records queued during the rollback", () => {
		// e.g. an IRC auto-reply appended while a rolled-back switchSession's async work ran.
		const irc = new IrcBridge(bridgeHost());
		const original = userAside("ORIGINAL");
		irc.queueAside([original]);
		const snapshot = irc.clearPending();
		expect(irc.hasPending()).toBe(false);
		const duringRollback = userAside("DURING_ROLLBACK");
		irc.queueAside([duringRollback]);

		irc.restorePending(snapshot);
		expect(irc.drainPending()).toEqual([original, duringRollback]);
	});

	it("IrcBridge boundary snapshots carry deferred wakes with the other queues", () => {
		// A parked wake surviving a session switch would wake the new transcript with the old peer message.
		const irc = new IrcBridge(bridgeHost());
		irc.queueDeferredWake([peerWake]);
		const snapshot = irc.clearPending();
		expect(irc.hasPending()).toBe(false);
		expect(irc.drainDeferredWakes()).toEqual([]);
		irc.restorePending(snapshot);
		expect(irc.drainDeferredWakes()).toEqual([peerWake]);
		expect(irc.hasPending()).toBe(false);
	});

	it("IrcBridge parks deferred wakes where turn injection cannot flush them", () => {
		// Flushing a pooled deferred wake as an ordinary aside, with no observer, would never answer the sender.
		const emitted: AgentMessage[] = [];
		const irc = new IrcBridge(
			bridgeHost({
				agent: {
					emitExternalEvent: (event: { message: AgentMessage }) => emitted.push(event.message),
				} as unknown as Agent,
			}),
		);
		const aside = userAside("NOTE");
		irc.queueDeferredWake([peerWake]);
		irc.queueAside([aside]);
		expect(irc.hasPending()).toBe(true);
		irc.flushPending();
		expect(emitted).toEqual([aside, aside]);
		expect(irc.drainPending()).toEqual([]);
		expect(irc.drainDeferredWakes()).toEqual([peerWake]);
		expect(irc.hasPending()).toBe(false);
	});

	it("drops a queued aside before a committed newSession() hook finishes", async () => {
		const started = Promise.withResolvers<void>();
		const hookReached = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_switch", async () => {
					hookReached.resolve();
					await releaseHook.promise;
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"held-new-session-hook",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const { session } = createSession({ responses: [stall(started)], config: { sessionManager, extensionRunner } });
		const run = session.prompt("go");
		await started.promise;

		const normalize = holdNormalize();
		let asideError: unknown;
		const aside = session.sendUserMessage("GENERATION_RACE_ASIDE", { deliverAs: "aside" }).catch(error => {
			asideError = error;
		});
		await normalize.started.promise;
		const previousId = session.sessionId;
		const created = session.newSession();
		await hookReached.promise;
		expect(session.sessionId).not.toBe(previousId);
		let ready = false;
		const waiting = session.waitForSessionTransition().then(() => {
			ready = true;
		});

		// newSession never rolls its generation back: the aside drops while the readiness hook is held.
		normalize.release.resolve();
		await setImmediate();
		expect(asideError).toBeInstanceOf(PromptDroppedError);
		expect(session.isSessionTransitioning).toBe(true);
		expect(ready).toBe(false);
		expect(transcriptCount(session, "GENERATION_RACE_ASIDE")).toBe(0);

		releaseHook.resolve();
		expect(await created).toBe(true);
		await waiting;
		await session.waitForIdle();
		expect(session.isSessionTransitioning).toBe(false);
		expect(transcriptCount(session, "GENERATION_RACE_ASIDE")).toBe(0);
		await aside;
		await run.catch(() => {});
	});

	it("routes a custom aside folded in plan mode through the event-emitting path so message_end fires", async () => {
		// The interactive extension sender relies on message_end to rebuild its transcript; plan mode
		// reaches the fold branch deterministically.
		const { session } = createSession();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const messageEndTypes: string[] = [];
		const messageEndSeen = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "custom") {
				messageEndTypes.push(event.message.customType);
				messageEndSeen.resolve();
			}
		});

		const dispatched = await session.sendCustomMessage(extAside("PLAN_MODE_FOLD_ASIDE", true), {
			deliverAs: "aside",
		});
		await messageEndSeen.promise;

		expect(dispatched).toBe(false);
		expect(messageEndTypes).toContain("ext-aside");
		expect(transcriptCount(session, "PLAN_MODE_FOLD_ASIDE")).toBe(1);
	});

	it("validates the session generation before an idle sendCustomMessage aside dispatch", async () => {
		// Normalization outliving a concurrent newSession() must not prompt or fold the stale message.
		const { session } = createSession();
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const dispatched = session.sendCustomMessage(
			{
				customType: "ext-aside",
				content: [{ type: "text", text: "IDLE_GENERATION_ASIDE" }, image],
				display: true,
				attribution: "agent",
			},
			{ deliverAs: "aside" },
		);
		await normalize.started.promise;
		await session.newSession();
		normalize.release.resolve();

		expect(await dispatched).toBe(false);
		expect(transcriptCount(session, "IDLE_GENERATION_ASIDE")).toBe(0);
	});

	it("rejects a queued custom aside with throwOnDrop when newSession replaces its transcript", async () => {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const { session } = createSession({ config: { sessionManager } });
		await session.prompt("original session");
		await session.waitForIdle();
		await sessionManager.ensureOnDisk();
		const originalFile = sessionManager.getSessionFile();
		if (!originalFile) throw new Error("Expected original session file");

		const marker = "DROPPED_CUSTOM_ASIDE";
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const aside = session.promptCustomMessage(
			{ ...extAside(marker, true), content: [{ type: "text", text: marker }, image] },
			{ streamingBehavior: "aside", queueOnly: true, throwOnDrop: true },
		);
		try {
			await normalize.started.promise;
			expect(await session.newSession()).toBe(true);
		} finally {
			normalize.release.resolve();
		}

		await expect(aside).rejects.toBeInstanceOf(PromptDroppedError);
		await session.waitForIdle();
		expect(await Bun.file(originalFile).text()).not.toContain(marker);
		expect(JSON.stringify(sessionManager.getEntries())).not.toContain(marker);
		expect(transcriptCount(session, marker)).toBe(0);
	});

	/**
	 * Another run takes the agent while the turn of a job's result is prepared, so that run takes the result as an
	 * aside. `firstResponse` answers the other run's first request. The session writes to `sessionManager`, in memory
	 * unless a caller gives a store on disk. Returns the outcome of the delivery's receipt so far, the message of the
	 * error it was discarded with, and the custom entries the session wrote to its transcript.
	 */
	async function deliverJobResultDuringAnotherRun(
		firstResponse: MockHandler,
		duringPreparation?: (current: AgentSession) => void,
		sessionManager: SessionManager = SessionManager.inMemory(tempDir.path()),
	) {
		const written = customEntryTexts(sessionManager);
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				let wakes = 0;
				pi.on("before_agent_start", event => {
					if (event.reason !== "wake" || wakes++ > 0) return;
					void created.agent.prompt("other work").catch(() => {});
					duringPreparation?.(created.session);
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"run-starting-hook",
		);
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const created = createSession({
			responses: [firstResponse],
			config: {
				sessionManager,
				extensionRunner: new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry),
				agentId: "Main",
				ownedAsyncJobManager: manager,
			},
		});
		const { session: current, mock } = created;
		const flushed = Promise.withResolvers<void>();
		const flush = current.yieldQueue.flush.bind(current.yieldQueue);
		spyOn(current.yieldQueue, "flush").mockImplementation(async mode => {
			await flush(mode);
			flushed.resolve();
		});
		const enqueue = spyOn(current.yieldQueue, "enqueueWithReceipt");

		manager.register("bash", "build", async () => "BUILD_RESULT_TEXT", { id: "job-1", ownerId: "Main" });
		await flushed.promise;
		const receipt = enqueue.mock.results[0]?.value as Promise<void> | undefined;
		if (!receipt) throw new Error("Expected the job result's delivery");
		let outcome: "delivered" | "discarded" | undefined;
		let discardReason: string | undefined;
		const settled = receipt.then(
			() => {
				outcome = "delivered";
			},
			(error: unknown) => {
				outcome = "discarded";
				discardReason = error instanceof Error ? error.message : String(error);
			},
		);
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		return { current, mock, settled, written, outcome: () => outcome, discardReason: () => discardReason };
	}

	for (const leave of ["newSession()", "switchSession()", "a refused switchSession()"] as const) {
		it(`keeps a job result's receipt pending while its aside waits for the running turn, and keeps the result once in the conversation of ${leave}`, async () => {
			const dir = path.join(tempDir.path(), "sessions");
			const targetFile = leave === "newSession()" ? undefined : await createTargetSessionFile(dir);
			const { current, mock, settled, outcome, written } = await deliverJobResultDuringAnotherRun(
				{ content: ["working"], delayMs: 60_000 },
				undefined,
				SessionManager.create(tempDir.path(), dir),
			);
			expect(outcome()).toBeUndefined();
			expect(JSON.stringify(current.agent.state.messages)).not.toContain("BUILD_RESULT_TEXT");
			const leftFile = current.sessionManager.getSessionFile()!;
			const requests = mock.calls.length;
			const refuse =
				leave === "a refused switchSession()"
					? spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
							throw new Error("fixture refused the switch");
						})
					: undefined;

			// The transition aborts that turn before it writes the aside; the result stays in the conversation it leaves,
			// with no turn, unless the transition does not go on: then it gets the one turn.
			let wentOn: boolean;
			try {
				wentOn = targetFile
					? await current.switchSession(targetFile).catch(() => false)
					: await current.newSession();
			} finally {
				refuse?.mockRestore();
			}
			await settled;
			await current.waitForIdle();
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			await current.waitForIdle();
			await current.sessionManager.flush();
			const seen = {
				wentOn,
				outcome: outcome(),
				kept: resultEntries(written()).length,
				inLeft: (await Bun.file(leftFile).text()).split("BUILD_RESULT_TEXT").length - 1,
				inNew: wentOn && JSON.stringify(current.sessionManager.getEntries()).includes("BUILD_RESULT_TEXT"),
				// The copies of the result in each request after the transition that carried it.
				carried: mock.calls
					.slice(requests)
					.map(call => JSON.stringify(call.context.messages).split("BUILD_RESULT_TEXT").length - 1)
					.filter(count => count > 0),
			};
			console.log(`[stranded aside ${leave}] ${JSON.stringify(seen)}`);
			const goesOn = leave !== "a refused switchSession()";
			expect(seen).toEqual({
				wentOn: goesOn,
				outcome: "delivered",
				kept: 1,
				inLeft: 1,
				inNew: false,
				carried: goesOn ? [] : [1],
			});
		});
	}

	it("settles a job result's receipt when the running turn writes its aside", async () => {
		const release = Promise.withResolvers<void>();
		const { current, mock, settled, outcome } = await deliverJobResultDuringAnotherRun(async () => {
			await release.promise;
			return { content: ["working"] };
		});
		expect(outcome()).toBeUndefined();

		release.resolve();
		await settled;
		await current.waitForIdle();
		expect(outcome()).toBe("delivered");
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain("BUILD_RESULT_TEXT");
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("BUILD_RESULT_TEXT");
	});

	it("keeps a job result in the transcript, settling its receipt, when the session is disposed during the preparation of the result's turn while another run takes the agent", async () => {
		const release = Promise.withResolvers<void>();
		let disposed: Promise<void> | undefined;
		const { settled, outcome, written } = await deliverJobResultDuringAnotherRun(
			// The other run streams until released, through the dispose's abort too.
			async () => {
				await release.promise;
				return { content: ["working"] };
			},
			current => {
				disposed = current.dispose();
			},
		);
		if (!disposed) throw new Error("Expected the dispose to start during the preparation");
		// No turn of a disposed session takes the result, so the dispose writes it to the transcript without a turn,
		// which settles its receipt, rather than leaving the flush to discard it or hand it to the other run.
		const atDispose = { outcome: outcome(), kept: resultEntries(written()).length };

		release.resolve();
		await disposed;
		await settled;
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		// Written once: neither the other run nor the end of the preparation writes it again.
		const seen = { atDispose, outcome: outcome(), kept: resultEntries(written()).length };
		console.log(`[preparation dispose] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ atDispose: { outcome: "delivered", kept: 1 }, outcome: "delivered", kept: 1 });
	}, 15_000);

	it("leaves a job result's receipt to the disposal's close when the seal comes while its flush runs, and discards it when that close is refused", async () => {
		const release = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(tempDir.path());
		// The receipt's flush, which starts once the dispose has written the result, ends only after the seal, once
		// the close has started: the close then decides what the transcript holds.
		const closeStarted = Promise.withResolvers<void>();
		const flushReturned = Promise.withResolvers<void>();
		let heldFlushes = 0;
		const flush = sessionManager.flush.bind(sessionManager);
		spyOn(sessionManager, "flush").mockImplementation(async options => {
			if (heldFlushes > 0 || !JSON.stringify(sessionManager.getEntries()).includes("BUILD_RESULT_TEXT")) {
				return flush(options);
			}
			heldFlushes++;
			await closeStarted.promise;
			await flush(options);
			flushReturned.resolve();
		});
		const letClose = Promise.withResolvers<void>();
		const close = sessionManager.close.bind(sessionManager);
		spyOn(sessionManager, "close").mockImplementation(async () => {
			closeStarted.resolve();
			await letClose.promise;
			await close();
			throw new Error("fixture refused the close");
		});
		let disposed: Promise<void> | undefined;
		const { settled, outcome, written } = await deliverJobResultDuringAnotherRun(
			// The other run streams until released, through the dispose's abort too.
			async () => {
				await release.promise;
				return { content: ["working"] };
			},
			current => {
				disposed = current.dispose();
			},
			sessionManager,
		);
		if (!disposed) throw new Error("Expected the dispose to start during the preparation");
		const disposal = disposed.then(
			() => "resolved",
			(error: Error) => error.message,
		);
		// The dispose wrote the result, and its receipt waits for the flush, which started before the seal.
		const atDispose = { outcome: outcome(), kept: resultEntries(written()).length, heldFlushes };

		release.resolve();
		await closeStarted.promise;
		await flushReturned.promise;
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		// If `outcome` is "delivered" here, the receipt committed on a flush the seal crossed, before the close ended.
		const whileClosing = outcome();
		letClose.resolve();
		const disposedWith = await disposal;
		await settled;
		// The dispose rejected, and a second dispose would reject again: the test's cleanup leaves it.
		session = undefined;
		const seen = { atDispose, whileClosing, disposedWith, outcome: outcome() };
		console.log(`[receipt flush crossed by the seal] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({
			atDispose: { outcome: undefined, kept: 1, heldFlushes: 1 },
			whileClosing: undefined,
			disposedWith: "fixture refused the close",
			outcome: "discarded",
		});
	}, 15_000);

	/**
	 * A job result's IRC wake waits out a session switch that does not commit. The result waits as an aside for another
	 * run, an abort strands it, and the stranded aside wakes a turn of its own. That wake holds in
	 * `whenWorkPoolYieldSettled` (a pooled turn's yield transition in flight, here held by the test) while a switch
	 * aborts it, bumps the session generation and waits in `setSessionFile`, which then refuses it. Released then, the
	 * wake's preparation ends cancelled and it waits in its generation check for the switch, whose rollback puts the
	 * generation back. The switch keeps the result the wake holds in the conversation it leaves before it waits.
	 * `alone`: nothing else happens. `dispose`: the session is disposed while the switch waits. `failed`: the wake's
	 * preparation fails instead of ending cancelled, and the wake waits for the switch in its failure path.
	 */
	async function waitOutUncommittedSwitch(mode: "alone" | "dispose" | "failed") {
		const disposeDuringWait = mode === "dispose";
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);

		const delivered = await deliverJobResultDuringAnotherRun(
			{ content: ["working"], delayMs: 60_000 },
			undefined,
			SessionManager.create(tempDir.path(), sessionDir),
		);
		const { current } = delivered;
		// The result waits as an aside for the other run.
		expect(delivered.outcome()).toBeUndefined();
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
		});

		const wakeWaiting = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		const settled = current.whenWorkPoolYieldSettled.bind(current);
		spyOn(current, "whenWorkPoolYieldSettled").mockImplementation(async () => {
			wakeWaiting.resolve();
			await releaseWake.promise;
			return settled();
		});
		const switchHeld = Promise.withResolvers<void>();
		const releaseSwitch = Promise.withResolvers<void>();
		const setSessionFileSpy = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			switchHeld.resolve();
			await releaseSwitch.promise;
			throw new Error("forced switch failure");
		});
		let switched: Promise<unknown> | undefined;
		try {
			// The abort ends the other run before it takes the aside; the stranded result wakes a turn of its own.
			await current.abort();
			await wakeWaiting.promise;
			switched = current.switchSession(targetFile).then(
				() => "switched",
				(error: unknown) => (error instanceof Error ? error.name : String(error)),
			);
			// The switch has aborted the wake's setup and bumped the generation; it waits before it can roll back.
			await switchHeld.promise;
			if (mode === "failed") {
				// The first step of the preparation throws once the wake goes on.
				spyOn(current, "startPendingMCPDiscovery").mockImplementationOnce(() => {
					throw new Error("fixture preparation failure");
				});
			}
			releaseWake.resolve();
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			// The switch kept the result the wake holds before it waited: the transcript has it, and its receipt settled.
			const keptAtSwitch = delivered.outcome() === "delivered" && resultEntries(delivered.written()).length === 1;
			const disposal = disposeDuringWait ? current.dispose() : undefined;
			releaseSwitch.resolve();
			const switchOutcome = await switched;
			await disposal;
			await delivered.settled;
			if (!disposeDuringWait) await current.waitForIdle();
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			return {
				keptAtSwitch,
				switchOutcome,
				outcome: delivered.outcome(),
				discardReason: delivered.discardReason(),
				kept: resultEntries(delivered.written()).length,
				named: named.length,
				modelSaw: delivered.mock.calls.filter(call =>
					JSON.stringify(call.context.messages).includes("BUILD_RESULT_TEXT"),
				).length,
			};
		} finally {
			releaseWake.resolve();
			releaseSwitch.resolve();
			await switched;
			setSessionFileSpy.mockRestore();
		}
	}

	it("control: a job result whose wake waited out a switch that rolled back by itself still reaches one turn", async () => {
		const seen = await waitOutUncommittedSwitch("alone");
		console.log(`[switch-window control] ${JSON.stringify(seen)}`);
		// The turn comes once, from the kept result or from the wake: the wake leaves out the result the switch kept.
		expect({
			keptAtSwitch: seen.keptAtSwitch,
			rolledBack: seen.switchOutcome !== "switched",
			outcome: seen.outcome,
			kept: seen.kept,
			modelSaw: seen.modelSaw,
		}).toEqual({ keptAtSwitch: true, rolledBack: true, outcome: "delivered", kept: 1, modelSaw: 1 });
	}, 15_000);

	it("keeps a job result once when the session is disposed while its wake waits out a switch that does not commit", async () => {
		const seen = await waitOutUncommittedSwitch("dispose");
		console.log(`[switch-window dispose] ${JSON.stringify(seen)}`);
		// The switch kept the result in the conversation it leaves before it waited, and the rollback returns to that
		// conversation; the dispose starts no turn.
		expect({
			keptAtSwitch: seen.keptAtSwitch,
			rolledBack: seen.switchOutcome !== "switched",
			kept: seen.kept,
			named: seen.named,
			outcome: seen.outcome,
			modelSaw: seen.modelSaw,
		}).toEqual({ keptAtSwitch: true, rolledBack: true, kept: 1, named: 0, outcome: "delivered", modelSaw: 0 });
	}, 15_000);

	it("keeps a job result once when its wake's preparation fails while it waits out a switch that does not commit", async () => {
		const seen = await waitOutUncommittedSwitch("failed");
		console.log(`[switch-window failed preparation] ${JSON.stringify(seen)}`);
		// The failed wake records its records with no turn, but not the result the switch kept; that one gets its turn.
		expect({
			keptAtSwitch: seen.keptAtSwitch,
			rolledBack: seen.switchOutcome !== "switched",
			outcome: seen.outcome,
			kept: seen.kept,
			modelSaw: seen.modelSaw,
		}).toEqual({ keptAtSwitch: true, rolledBack: true, outcome: "delivered", kept: 1, modelSaw: 1 });
	}, 15_000);

	/**
	 * A job result's idle turn whose wake turn observer runs `observe` (the observer an IRC host sets, here the test's)
	 * when its preparation has ended. Returns the outcome of the result's receipt, the result entries the session wrote
	 * and the notices that named the job.
	 */
	async function deliverJobResultToObserver(observe: (current: AgentSession) => Promise<void> | undefined) {
		const manager = new AsyncJobManager({});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const written = customEntryTexts(sessionManager);
		const { session: current } = createSession({
			responses: [{ content: ["done"] }],
			config: { sessionManager, agentId: "Main", asyncJobManager: manager },
		});
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
		});
		const enqueue = spyOn(current.yieldQueue, "enqueueWithReceipt");
		// Boxed: resolving with the dispose's promise itself would adopt it.
		const observed = Promise.withResolvers<{ disposal: Promise<void> | undefined }>();
		current.setIrcWakeTurnObserver(() => {
			observed.resolve({ disposal: observe(current) });
			return undefined;
		});
		try {
			manager.register("bash", "build", async () => "BUILD_RESULT_TEXT", { id: "job-1", ownerId: "Main" });
			const { disposal } = await observed.promise;
			const receipt = enqueue.mock.results[0]?.value as Promise<void> | undefined;
			if (!receipt) throw new Error("Expected the job result's delivery");
			const outcome = await receipt.then(
				() => "delivered",
				(error: unknown) => `discarded: ${error instanceof Error ? error.message : String(error)}`,
			);
			await disposal;
			if (!disposal) await current.waitForIdle();
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			return {
				disposedByObserver: disposal !== undefined,
				outcome,
				kept: resultEntries(written()).length,
				named: named.length,
			};
		} finally {
			await current.dispose();
			await manager.dispose();
		}
	}

	it("control: a job result whose wake turn observer lets the turn start is written once", async () => {
		const seen = await deliverJobResultToObserver(() => undefined);
		console.log(`[observer control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposedByObserver: false, outcome: "delivered", kept: 1, named: 0 });
	}, 15_000);

	it("keeps a job result in the transcript, settling its receipt, when the wake turn observer disposes the session", async () => {
		// The observer runs after the preparation, when the turn is still unclaimed: the dispose keeps the result the
		// wake still holds, as it does for one whose preparation it interrupts, and the wake starts no turn.
		const seen = await deliverJobResultToObserver(current => current.dispose());
		console.log(`[observer dispose] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposedByObserver: true, outcome: "delivered", kept: 1, named: 0 });
	}, 15_000);

	/**
	 * The same for an IRC wake: the result waits as an aside for another run, an abort strands it, and the stranded
	 * aside wakes a turn of its own, whose observer runs `observe` once the preparation has ended. Returns whether the
	 * IRC wake ran (its pooled-yield wait, `whenWorkPoolYieldSettled`, is called by that wake alone), the outcome of
	 * the result's receipt, the result entries the session wrote and the notices that named the job.
	 */
	async function wakeStrandedJobResultToObserver(observe: (current: AgentSession) => Promise<void> | undefined) {
		const delivered = await deliverJobResultDuringAnotherRun({ content: ["working"], delayMs: 60_000 });
		const { current } = delivered;
		expect(delivered.outcome()).toBeUndefined();
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
		});
		let viaIrcWake = false;
		const settled = current.whenWorkPoolYieldSettled.bind(current);
		spyOn(current, "whenWorkPoolYieldSettled").mockImplementation(() => {
			viaIrcWake = true;
			return settled();
		});
		// Boxed: resolving with the dispose's promise itself would adopt it.
		const observed = Promise.withResolvers<{ disposal: Promise<void> | undefined }>();
		current.setIrcWakeTurnObserver(() => {
			observed.resolve({ disposal: observe(current) });
			return undefined;
		});
		// The abort ends the other run before it takes the aside; the stranded result wakes a turn of its own.
		await current.abort();
		const { disposal } = await observed.promise;
		await delivered.settled;
		await disposal;
		if (!disposal) await current.waitForIdle();
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		return {
			viaIrcWake,
			disposedByObserver: disposal !== undefined,
			outcome: delivered.outcome(),
			kept: resultEntries(delivered.written()).length,
			named: named.length,
		};
	}

	it("control: a job result whose IRC wake turn observer lets the turn start is written once", async () => {
		const seen = await wakeStrandedJobResultToObserver(() => undefined);
		console.log(`[irc observer control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ viaIrcWake: true, disposedByObserver: false, outcome: "delivered", kept: 1, named: 0 });
	}, 15_000);

	it("keeps a job result in the transcript, settling its receipt, when the IRC wake turn observer disposes the session", async () => {
		const seen = await wakeStrandedJobResultToObserver(current => current.dispose());
		console.log(`[irc observer dispose] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ viaIrcWake: true, disposedByObserver: true, outcome: "delivered", kept: 1, named: 0 });
	}, 15_000);

	it("keeps a job result once, settling its receipt, when the session is disposed while the result's IRC wake waits to prepare its turn", async () => {
		// The stranded result's IRC wake waits for a pooled-yield transition (`whenWorkPoolYieldSettled`, called by that
		// wake alone) and then for its turn's preparation; the session is disposed in that wait. The dispose keeps the
		// result the wake holds, and the wake, which then finds the session disposed, does not write it again.
		const delivered = await deliverJobResultDuringAnotherRun({ content: ["working"], delayMs: 60_000 });
		const { current } = delivered;
		expect(delivered.outcome()).toBeUndefined();
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
		});
		const reached = Promise.withResolvers<void>();
		let disposal: Promise<void> | undefined;
		const yieldSettled = current.whenWorkPoolYieldSettled.bind(current);
		spyOn(current, "whenWorkPoolYieldSettled").mockImplementation(() => {
			queueMicrotask(() => {
				disposal ??= current.dispose();
				reached.resolve();
			});
			return yieldSettled();
		});
		// The abort ends the other run before it takes the aside; the stranded result wakes a turn of its own.
		await current.abort();
		const disposedInWait = await Promise.race([reached.promise.then(() => true), Bun.sleep(5_000).then(() => false)]);
		await disposal;
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		const seen = {
			disposedInWait,
			outcome: delivered.outcome(),
			kept: resultEntries(delivered.written()).length,
			named: named.length,
		};
		console.log(`[irc preparation dispose] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ disposedInWait: true, outcome: "delivered", kept: 1, named: 0 });
	}, 15_000);

	/**
	 * The stranded job result's IRC wake (as above) meets a compaction that is replacing the context and waits behind
	 * it (`SessionMaintenance.waitForContextReplacement`, held here from the abort on). `where` picks the wait that the
	 * hold catches: the wake's own (`"wake"`, a wait in `#startIrcWake`), or the idle delivery window's before the
	 * wake starts (`"window"`), while the records are still in the IRC queue. With `dispose` the session is disposed
	 * during the held wait, and the compaction ends after that. Returns whether the hold caught a wait, whether the
	 * wake began its turn's preparation before the compaction ended (`whenWorkPoolYieldSettled`, which only an IRC
	 * wake calls), whether the dispose ended within 5 s (well within its wait for format steps, RESULT_DELAY_BOUND_MS,
	 * 10 s), the outcome of the result's receipt as the dispose returned and at the end, the result entries the
	 * session wrote and the notices that named the job.
	 */
	async function holdStrandedJobResultBehindCompaction(dispose: boolean, where: "wake" | "window" = "wake") {
		const delivered = await deliverJobResultDuringAnotherRun({ content: ["working"], delayMs: 60_000 });
		const { current } = delivered;
		expect(delivered.outcome()).toBeUndefined();
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
		});
		let wakePrepared = false;
		const yieldSettled = current.whenWorkPoolYieldSettled.bind(current);
		spyOn(current, "whenWorkPoolYieldSettled").mockImplementation(() => {
			wakePrepared = true;
			return yieldSettled();
		});
		const parkedWait = Promise.withResolvers<void>();
		const compaction = Promise.withResolvers<void>();
		let held = false;
		const hold = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
			if (held || new Error().stack?.includes("startIrcWake") !== (where === "wake")) return undefined;
			held = true;
			parkedWait.resolve();
			return compaction.promise;
		});
		try {
			// The abort ends the other run before it takes the aside; the stranded result waits for its wake.
			await current.abort();
			const parked = await Promise.race([parkedWait.promise.then(() => true), Bun.sleep(5_000).then(() => false)]);
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			const preparedWhileParked = wakePrepared;
			const disposeStarted = performance.now();
			const disposal = dispose && parked ? current.dispose() : undefined;
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			compaction.resolve();
			await disposal;
			const disposeFast = disposal !== undefined && performance.now() - disposeStarted < 5_000;
			const outcomeAtDispose = disposal ? delivered.outcome() : undefined;
			if (!disposal && parked) {
				await delivered.settled;
				await current.waitForIdle();
			}
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			return {
				parked,
				preparedWhileParked,
				disposed: disposal !== undefined,
				disposeFast,
				outcomeAtDispose,
				outcome: delivered.outcome(),
				kept: resultEntries(delivered.written()).length,
				named: named.length,
			};
		} finally {
			compaction.resolve();
			hold.mockRestore();
		}
	}

	it("control: a job result whose IRC wake parked behind a compaction is written once when the compaction ends", async () => {
		const seen = await holdStrandedJobResultBehindCompaction(false);
		console.log(`[parked wake control] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({
			parked: true,
			preparedWhileParked: false,
			disposed: false,
			disposeFast: false,
			outcomeAtDispose: undefined,
			outcome: "delivered",
			kept: 1,
			named: 0,
		});
	}, 40_000);

	it("keeps a job result in the transcript, settling its receipt, when the session is disposed while the result's IRC wake waits out a compaction", async () => {
		const seen = await holdStrandedJobResultBehindCompaction(true);
		console.log(`[parked wake dispose] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({
			parked: true,
			preparedWhileParked: false,
			disposed: true,
			disposeFast: true,
			outcomeAtDispose: "delivered",
			outcome: "delivered",
			kept: 1,
			named: 0,
		});
	}, 40_000);

	it("control: a dispose does not wait for a job result that the IRC queue holds for the idle delivery window", async () => {
		// The dispose writes the queued record (`IrcBridge.flushPending`) without waiting for a turn, which the
		// dispose's wait for format steps does not wait for either.
		const held = await holdStrandedJobResultBehindCompaction(true, "window");
		const seen = {
			parked: held.parked,
			disposed: held.disposed,
			disposeFast: held.disposeFast,
			kept: held.kept,
			named: held.named,
		};
		console.log(`[queued wake dispose] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ parked: true, disposed: true, disposeFast: true, kept: 1, named: 0 });
	}, 40_000);

	it("settles the receipt of a job result that the IRC queue holds for the idle delivery window when the dispose writes it", async () => {
		const seen = await holdStrandedJobResultBehindCompaction(true, "window");
		console.log(`[queued wake receipt] ${JSON.stringify(seen)}`);
		expect(seen).toMatchObject({
			parked: true,
			disposed: true,
			disposeFast: true,
			outcomeAtDispose: "delivered",
			outcome: "delivered",
			kept: 1,
			named: 0,
		});
	}, 40_000);

	for (const timing of ["synchronous", "microtask"] as const) {
		it(`keeps a job result once, settling its receipt, when a wake-state subscriber disposes the session in a ${timing} callback as the result's IRC wake starts`, async () => {
			// The wake tells its subscribers that it started (an IRC host reads that to schedule its own work); one that
			// disposes the session then must find the records held, so the dispose keeps the completed result.
			const delivered = await deliverJobResultDuringAnotherRun({ content: ["working"], delayMs: 60_000 });
			const { current } = delivered;
			expect(delivered.outcome()).toBeUndefined();
			const wakeWaiting = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			// Boxed: resolving with the dispose's promise itself would adopt it.
			const disposalReady = Promise.withResolvers<{ disposal: Promise<void> }>();
			const yieldSettled = current.whenWorkPoolYieldSettled.bind(current);
			const gate = spyOn(current, "whenWorkPoolYieldSettled").mockImplementation(() => {
				wakeWaiting.resolve();
				return release.promise.then(yieldSettled);
			});
			let requested = false;
			const stop = current.subscribeWakeState(() => {
				if (requested || !new Error().stack?.includes("startIrcWake")) return;
				requested = true;
				const dispose = () => disposalReady.resolve({ disposal: current.dispose() });
				if (timing === "synchronous") dispose();
				else queueMicrotask(dispose);
			});
			try {
				// The abort ends the other run before it takes the aside; the stranded result wakes a turn of its own.
				await current.abort();
				await wakeWaiting.promise;
				const { disposal } = await disposalReady.promise;
				await disposal;
				const atDispose = { kept: resultEntries(delivered.written()).length, outcome: delivered.outcome() };
				release.resolve();
				await delivered.settled;
				const seen = { atDispose, kept: resultEntries(delivered.written()).length, outcome: delivered.outcome() };
				console.log(`[wake state dispose ${timing}] ${JSON.stringify(seen)}`);
				expect(seen).toEqual({
					atDispose: { kept: 1, outcome: "delivered" },
					kept: 1,
					outcome: "delivered",
				});
			} finally {
				release.resolve();
				stop();
				gate.mockRestore();
			}
		}, 20_000);
	}

	for (const timing of ["synchronous", "microtask"] as const) {
		it(`keeps a job result once, settling its receipt, when the IRC wake turn observer starts a competing turn and disposes the session in a ${timing} callback`, async () => {
			// The competing turn takes the agent, so the wake's own prompt fails busy once it runs (the microtask case:
			// the observer has returned before the dispose begins). The result then belongs to no turn and no queue.
			const delivered = await deliverJobResultDuringAnotherRun({ content: ["working"], delayMs: 60_000 });
			const { current } = delivered;
			expect(delivered.outcome()).toBeUndefined();
			// Boxed: resolving with the dispose's promise itself would adopt it.
			const observed = Promise.withResolvers<{ disposal: Promise<void> }>();
			let claimed = false;
			let busyAttempts = 0;
			const prompt = current.agent.prompt.bind(current.agent);
			spyOn(current.agent, "prompt").mockImplementation((input, ...args) => {
				if (JSON.stringify(input).includes("BUILD_RESULT_TEXT") && current.agent.state.isStreaming) busyAttempts++;
				return Reflect.apply(prompt, undefined, [input, ...args]);
			});
			current.setIrcWakeTurnObserver(records => {
				if (!JSON.stringify(records).includes("BUILD_RESULT_TEXT")) return undefined;
				current.setIrcWakeTurnObserver(undefined);
				void current.agent.prompt("Competing turn from observer").catch(() => {});
				claimed = current.agent.state.isStreaming;
				const dispose = () => observed.resolve({ disposal: current.dispose() });
				if (timing === "synchronous") dispose();
				else queueMicrotask(dispose);
				return undefined;
			});
			// The abort ends the other run before it takes the aside; the stranded result wakes a turn of its own.
			await current.abort();
			const { disposal } = await observed.promise;
			await disposal;
			for (let turn = 0; turn < 50; turn++) await setImmediate();
			const seen = {
				claimed,
				busyAttempts,
				kept: resultEntries(delivered.written()).length,
				outcome: delivered.outcome(),
			};
			console.log(`[irc observer competes ${timing}] ${JSON.stringify(seen)}`);
			expect(seen).toEqual({
				claimed: true,
				busyAttempts: timing === "synchronous" ? 0 : 1,
				kept: 1,
				outcome: "delivered",
			});
		}, 20_000);
	}

	for (const timing of ["synchronous", "microtask"] as const) {
		it(`keeps a job result once, settling its receipt, when the wake turn observer starts a competing turn and disposes the session in a ${timing} callback`, async () => {
			let busyAttempts = 0;
			const seen = await deliverJobResultToObserver(current => {
				const prompt = current.agent.prompt.bind(current.agent);
				spyOn(current.agent, "prompt").mockImplementation((input, ...args) => {
					if (JSON.stringify(input).includes("BUILD_RESULT_TEXT") && current.agent.state.isStreaming)
						busyAttempts++;
					return Reflect.apply(prompt, undefined, [input, ...args]);
				});
				void current.agent.prompt("Competing turn from observer").catch(() => {});
				if (timing === "synchronous") return current.dispose();
				const disposed = Promise.withResolvers<void>();
				queueMicrotask(() => {
					current.dispose().then(disposed.resolve, disposed.reject);
				});
				return disposed.promise;
			});
			console.log(`[observer competes ${timing}] ${JSON.stringify({ ...seen, busyAttempts })}`);
			expect({ ...seen, busyAttempts }).toEqual({
				disposedByObserver: true,
				outcome: "delivered",
				kept: 1,
				named: 0,
				busyAttempts: timing === "synchronous" ? 0 : 1,
			});
		}, 20_000);
	}

	/**
	 * A job result's idle turn on a session whose journal is on disk (`RefusingJournal`, refusing the result's writes
	 * when `refuses`), after a seed turn; the wake turn observer disposes the session. Returns how the dispose ended,
	 * the journal's lines holding the result after it, the outcome of the result's receipt (unsettled 2 s after the
	 * dispose), the notices naming the job, whether the journal was asked to write the result and the model calls.
	 */
	async function disposeFromObserverOverJournal(refuses: boolean) {
		const journal = new RefusingJournal("JOURNAL_RESULT_TEXT", refuses);
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "journals"), journal);
		const manager = new AsyncJobManager({});
		const { session: current, mock } = createSession({
			responses: [{ content: ["JOURNAL_SEED_REPLY"] }],
			config: { sessionManager, agentId: "Main", asyncJobManager: manager },
		});
		await current.prompt("Persist a seed turn.");
		await sessionManager.flush();
		const file = sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a journal on disk");
		expect(await Bun.file(file).text()).toContain("JOURNAL_SEED_REPLY");
		const named: string[] = [];
		current.subscribe(event => {
			if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
		});
		const enqueue = spyOn(current.yieldQueue, "enqueueWithReceipt");
		// Boxed: resolving with the dispose's promise itself would adopt it.
		const observed = Promise.withResolvers<{ disposal: Promise<string> }>();
		current.setIrcWakeTurnObserver(() => {
			observed.resolve({
				disposal: current.dispose().then(
					() => "closed",
					(error: unknown) => String(error),
				),
			});
			return undefined;
		});
		try {
			manager.register("bash", "build", async () => "JOURNAL_RESULT_TEXT", { id: "job-1", ownerId: "Main" });
			const { disposal } = await observed.promise;
			const close = await disposal;
			const receipt = enqueue.mock.results[0]?.value as Promise<void> | undefined;
			if (!receipt) throw new Error("Expected the job result's delivery");
			// The dispose has ended, so a receipt still pending stays pending: the bound only names that outcome, it
			// waits for nothing a settled receipt needs.
			const outcome = await Promise.race([
				receipt.then(
					() => "delivered",
					() => "discarded",
				),
				Bun.sleep(2_000).then(() => "unsettled"),
			]);
			const lines = (await Bun.file(file).text()).split("\n");
			return {
				close,
				after: lines.filter(line => line.includes("JOURNAL_RESULT_TEXT")).length,
				outcome,
				named: named.length,
				attempted: journal.attempts > 0,
				calls: mock.calls.length,
			};
		} finally {
			// The dispose already ended, also when its close failed: the shared teardown must not await it again.
			session = undefined;
			await manager.dispose();
		}
	}

	it("control: a job result the wake turn observer's dispose keeps reaches a journal on disk that takes it", async () => {
		const seen = await disposeFromObserverOverJournal(false);
		console.log(`[observer journal accepts] ${JSON.stringify(seen)}`);
		expect(seen).toEqual({ close: "closed", after: 1, outcome: "delivered", named: 0, attempted: true, calls: 1 });
	}, 30_000);

	it("discards the receipt of a job result the wake turn observer's dispose keeps, naming the job, when the journal refuses it", async () => {
		const seen = await disposeFromObserverOverJournal(true);
		console.log(`[observer journal refuses] ${JSON.stringify(seen)}`);
		expect(seen.close).toContain("fixture refused the result publication");
		expect({ ...seen, close: undefined }).toEqual({
			close: undefined,
			after: 0,
			outcome: "discarded",
			named: 1,
			attempted: true,
			calls: 1,
		});
	}, 30_000);

	for (const disposing of [false, true]) {
		it(`settles a job result whose IRC wake parked behind a compaction after a switch rolls back ${disposing ? "during a dispose" : "without a dispose"}`, async () => {
			const dir = path.join(tempDir.path(), "sessions");
			const targetFile = await createTargetSessionFile(dir);
			const delivered = await deliverJobResultDuringAnotherRun(
				{ content: ["working"], delayMs: 60_000 },
				undefined,
				SessionManager.create(tempDir.path(), dir),
			);
			const { current } = delivered;
			expect(delivered.outcome()).toBeUndefined();
			const named: string[] = [];
			current.subscribe(event => {
				if (event.type === "notice" && event.message.includes("job-1")) named.push(event.message);
			});
			const parked = Promise.withResolvers<void>();
			const compaction = Promise.withResolvers<void>();
			let held = false;
			const hold = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
				if (held || !new Error().stack?.includes("startIrcWake")) return undefined;
				held = true;
				parked.resolve();
				return compaction.promise;
			});
			const switchHeld = Promise.withResolvers<void>();
			const releaseSwitch = Promise.withResolvers<void>();
			const setFile = spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
				switchHeld.resolve();
				await releaseSwitch.promise;
				throw new Error("fixture refused the switch");
			});
			try {
				// The abort ends the other run before it takes the aside; the stranded result's wake parks.
				await current.abort();
				await parked.promise;
				const switched = current.switchSession(targetFile).then(
					() => "switched",
					() => "rolled back",
				);
				await switchHeld.promise;
				const disposal = disposing ? current.dispose() : undefined;
				releaseSwitch.resolve();
				expect(await switched).toBe("rolled back");
				compaction.resolve();
				await disposal;
				if (!disposing) {
					await delivered.settled;
					await current.waitForIdle();
				}
				for (let turn = 0; turn < 50; turn++) await setImmediate();
				const seen = {
					kept: resultEntries(delivered.written()).length,
					named: named.length,
					outcome: delivered.outcome(),
				};
				console.log(`[parked rollback ${disposing ? "dispose" : "control"}] ${JSON.stringify(seen)}`);
				if (disposing) {
					// Settled either way, and the result is either in the transcript or named to the user, once.
					expect(seen.outcome ?? "unsettled").not.toBe("unsettled");
					expect(seen.kept + seen.named).toBe(1);
				} else expect(seen).toEqual({ kept: 1, named: 0, outcome: "delivered" });
			} finally {
				releaseSwitch.resolve();
				compaction.resolve();
				setFile.mockRestore();
				hold.mockRestore();
			}
		}, 20_000);
	}

	// The stranded job result's IRC wake waits out a compaction (as above) when a clear comes, in the wake itself or while
	// the IRC queue still holds the result for the idle delivery window: the result belongs before the reset boundary,
	// once, and to no request of the conversation that follows.
	for (const where of ["wake", "window"] as const) {
		it(`keeps a job result ${where === "wake" ? "whose IRC wake parked" : "that the IRC queue holds"} behind a compaction before the boundary of a clear that comes meanwhile`, async () => {
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const delivered = await deliverJobResultDuringAnotherRun(
				{ content: ["working"], delayMs: 60_000 },
				undefined,
				sessionManager,
			);
			const { current, mock } = delivered;
			const parked = Promise.withResolvers<void>();
			const compaction = Promise.withResolvers<void>();
			let held = false;
			const hold = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
				if (held || new Error().stack?.includes("startIrcWake") !== (where === "wake")) return undefined;
				held = true;
				parked.resolve();
				return compaction.promise;
			});
			try {
				// The abort ends the other run before it takes the aside; the stranded result's wake parks.
				await current.abort();
				await parked.promise;
				const requests = mock.calls.length;
				expect(await current.resetSessionContext()).toBeDefined();
				compaction.resolve();
				await delivered.settled;
				await current.waitForIdle();
				await current.prompt("after the clear");
				await current.waitForIdle();
				const entries = JSON.stringify(sessionManager.getEntries());
				const result = entries.indexOf("BUILD_RESULT_TEXT");
				const seen = {
					kept: resultEntries(delivered.written()).length,
					outcome: delivered.outcome(),
					beforeBoundary: result >= 0 && result < entries.indexOf('"reset_boundary"'),
					sentAfter: mock.calls
						.slice(requests)
						.filter(call => JSON.stringify(call.context.messages).includes("BUILD_RESULT_TEXT")).length,
				};
				console.log(`[parked ${where} clear] ${JSON.stringify(seen)}`);
				expect(seen).toEqual({ kept: 1, outcome: "delivered", beforeBoundary: true, sentAfter: 0 });
			} finally {
				compaction.resolve();
				hold.mockRestore();
			}
		}, 20_000);
	}

	// The same when a rewind in place comes meanwhile and does not move: the rewind keeps the result in this
	// conversation while the wake or the IRC queue still holds it, and the wake leaves the records kept. It is written
	// and drawn once, and at most one turn carries it, once.
	for (const where of ["wake", "window"] as const) {
		it(`keeps a job result ${where === "wake" ? "whose IRC wake parked" : "that the IRC queue holds"} behind a compaction once across a rewind that comes meanwhile`, async () => {
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const delivered = await deliverJobResultDuringAnotherRun(
				{ content: ["working"], delayMs: 60_000 },
				undefined,
				sessionManager,
			);
			const { current, mock } = delivered;
			let drawn = 0;
			current.subscribe(event => {
				if (event.type === "message_end" && JSON.stringify(event.message).includes("BUILD_RESULT_TEXT")) drawn++;
			});
			const parked = Promise.withResolvers<void>();
			const compaction = Promise.withResolvers<void>();
			let held = false;
			const hold = spyOn(SessionMaintenance.prototype, "waitForContextReplacement").mockImplementation(() => {
				if (held || new Error().stack?.includes("startIrcWake") !== (where === "wake")) return undefined;
				held = true;
				parked.resolve();
				return compaction.promise;
			});
			try {
				// The abort ends the other run before it takes the aside; the stranded result's wake parks.
				await current.abort();
				await parked.promise;
				const requests = mock.calls.length;
				const rewinding = current.abortForRewind();
				for (let turn = 0; turn < 50; turn++) await setImmediate();
				compaction.resolve();
				expect(await rewinding).toBe(false);
				// As the rewind's caller does when it does not move.
				current.releaseHeldResults();
				await Promise.race([delivered.settled, Bun.sleep(2_000)]);
				await current.waitForIdle();
				await Bun.sleep(300);
				await current.waitForIdle();
				const after = mock.calls.slice(requests);
				const seen = {
					kept: resultEntries(delivered.written()).length,
					drawn,
					inContext: JSON.stringify(current.agent.state.messages).split("BUILD_RESULT_TEXT").length - 1,
					atMostOneTurn: after.length <= 1,
					mostInRequest: Math.max(
						0,
						...after.map(call => JSON.stringify(call.context.messages).split("BUILD_RESULT_TEXT").length - 1),
					),
				};
				console.log(`[parked ${where} rewind] ${JSON.stringify({ ...seen, turns: after.length })}`);
				expect(seen).toEqual({ kept: 1, drawn: 1, inContext: 1, atMostOneTurn: true, mostInRequest: after.length });
			} finally {
				compaction.resolve();
				hold.mockRestore();
			}
		}, 20_000);
	}

	it("does not wake a stranded aside into an agent disconnected by an in-flight newSession()", async () => {
		// newSession() disconnects the agent before bumping the generation; an aside resolving in that
		// gap must not wake agent.prompt() on the disconnected agent.
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started)] });
		const run = session.prompt("go");
		await started.promise;

		const advisorsGateReached = Promise.withResolvers<void>();
		const releaseAdvisorsGate = Promise.withResolvers<void>();
		const drainAndDetach = SessionAdvisors.prototype.drainAndDetachRecorders;
		spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementation(async function (
			this: SessionAdvisors,
		) {
			advisorsGateReached.resolve();
			await releaseAdvisorsGate.promise;
			return drainAndDetach.call(this);
		});
		const normalize = holdNormalize();

		const aside = session.sendUserMessage("DISCONNECTED_ASIDE", { deliverAs: "aside" });
		await normalize.started.promise;
		const created = session.newSession();
		// Disconnect/abort have run; agent.reset() and the generation bump have not.
		await advisorsGateReached.promise;
		normalize.release.resolve();
		await aside;
		// A stray wake starts agent.prompt() asynchronously.
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(mock.calls).toHaveLength(1);

		releaseAdvisorsGate.resolve();
		expect(await created).toBe(true);
		await run.catch(() => {});
		await session.waitForIdle();
		expect(transcriptCount(session, "DISCONNECTED_ASIDE")).toBe(0);
	});

	it("preserves a normalized aside across a rolled-back switchSession()", async () => {
		// switchSession() bumps the generation, then restores it on failure; an aside normalized in
		// that window belongs to the still-live original session.
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [stall(started)],
			config: { sessionManager: SessionManager.create(tempDir.path(), sessionDir) },
		});
		const run = session.prompt("go");
		await started.promise;

		const normalize = holdNormalize();
		const setSessionFileReached = Promise.withResolvers<void>();
		const failSetSessionFile = Promise.withResolvers<void>();
		spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			setSessionFileReached.resolve();
			await failSetSessionFile.promise;
			throw new Error("forced switchSession failure");
		});
		const rollbackReached = Promise.withResolvers<void>();
		const releaseRollback = Promise.withResolvers<void>();
		session.setSessionSwitchReconciler(async () => {
			rollbackReached.resolve();
			await releaseRollback.promise;
		});
		let asideSettled = false;
		const aside = session.sendUserMessage("ROLLBACK_ASIDE", { deliverAs: "aside" }).then(() => {
			asideSettled = true;
		});

		await normalize.started.promise;
		const switched = session.switchSession(targetFile);
		await setSessionFileReached.promise;
		let ready = false;
		const waiting = session.waitForSessionTransition().then(() => {
			ready = true;
		});
		normalize.release.resolve();
		await setImmediate();
		expect(asideSettled).toBe(false);

		failSetSessionFile.resolve();
		await rollbackReached.promise;
		await setImmediate();
		// The restored generation owns the aside again while readiness still awaits reconciliation.
		expect(asideSettled).toBe(true);
		expect(session.isSessionTransitioning).toBe(true);
		expect(ready).toBe(false);

		releaseRollback.resolve();
		await expect(switched).rejects.toThrow("forced switchSession failure");
		await waiting;
		await session.waitForIdle();
		expect(session.isSessionTransitioning).toBe(false);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("ROLLBACK_ASIDE");
		await aside;
		await run.catch(() => {});
	});

	/**
	 * A "SubAgent" session whose wake turn backgrounds a job gated on `gate`; the job's continuation
	 * is the model call after the wake reply.
	 */
	function createBackgroundJobSession(before: MockHandler[]) {
		const events: string[] = [];
		const wakeCalled = Promise.withResolvers<void>();
		const observerFinished = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<string>();
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const { session, mock } = createSession({
			responses: [
				...before,
				() => {
					wakeCalled.resolve();
					return { content: ["started the rebuild"] };
				},
				() => {
					events.push("continuation-ran");
					return { content: ["rebuild finished"] };
				},
			],
			config: { agentId: "SubAgent", ownedAsyncJobManager: manager },
		});
		session.setIrcWakeTurnObserver(() => {
			events.push("observer-start");
			manager.register(
				"bash",
				"wake rebuild",
				({ signal }) => untilAborted(signal, gate.promise).then(() => "build ok"),
				{ id: "wake-job", ownerId: "SubAgent" },
			);
			return async () => {
				events.push("observer-finish");
				observerFinished.resolve();
			};
		});
		return { session, mock, events, wakeCalled, observerFinished, gate };
	}

	it("holds the wake observer across the async-result continuation so a late yield still registers (#11564)", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock, events, wakeCalled, observerFinished, gate } = createBackgroundJobSession([
			stall(started, "go turn"),
		]);
		// The agent-attributed run opens no observation; only the aside wake turn does.
		const run = session.prompt("go", { attribution: "agent" });
		await started.promise;
		await session.sendUserMessage("WAKE_BG_ASIDE", { deliverAs: "aside" });
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});
		await wakeCalled.promise;

		gate.resolve("BUILD GREEN");
		await observerFinished.promise;
		await session.waitForIdle();

		expect(events).toEqual(["observer-start", "continuation-ran", "observer-finish"]);
		expect(mock.calls.length).toBe(3);
		expect(sent(mock, 2)).toContain("build ok");
	});

	it("a plain idle IRC wake holds its observer through a background job's continuation (#11564)", async () => {
		const { session, mock, events, wakeCalled, observerFinished, gate } = createBackgroundJobSession([]);
		await session.deliverIrcMessage(ircMessage("m1", "peer", "SubAgent", "status?"));
		await wakeCalled.promise;

		// Must wait for the continuation without deadlocking the delivery on the in-flight bracket.
		gate.resolve("BUILD GREEN");
		await observerFinished.promise;
		await session.waitForIdle();

		expect(events).toEqual(["observer-start", "continuation-ran", "observer-finish"]);
		expect(mock.calls.length).toBe(2);
		expect(sent(mock, 1)).toContain("build ok");
	});

	it("waits for a wake turn's observer to report after the session has gone idle", async () => {
		const { session } = createSession({ config: { agentId: "SubAgent" } });
		const events: string[] = [];
		const reporting = Promise.withResolvers<void>();
		const artifactWritten = Promise.withResolvers<void>();
		session.setIrcWakeTurnObserver(() => async () => {
			reporting.resolve();
			// The task executor's observer writes the turn's artifact before it settles the agent.
			await artifactWritten.promise;
			events.push("reported");
		});

		await session.deliverIrcMessage(ircMessage("m1", "peer", "SubAgent", "status?"));
		await reporting.promise;
		await session.waitForIdle();
		events.push("idle");

		// A follow-up that lost the prompt race to this wake waits here before announcing its own turn.
		const observed = session.waitForTurnObservations().then(() => events.push("observed"));
		artifactWritten.resolve();
		await observed;
		expect(events).toEqual(["idle", "reported", "observed"]);
	});

	/** A session whose first model call blocks until `release`, with `^openai/gpt-test` taggable. */
	function createMentionSession(config?: Partial<AgentSessionConfig>) {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const created = createSession({
			responses: [
				async () => {
					started.resolve();
					await release.promise;
					return { content: ["done"] };
				},
			],
			config,
		});
		spyOn(modelRegistry, "getAvailable").mockReturnValue([created.mock]);
		return { ...created, started, release };
	}

	/** Runs `queue` while the first turn is busy, then returns the texts of the last model call. */
	async function queueWhileBusy(
		queue: (session: AgentSession) => Promise<unknown>,
		config?: Partial<AgentSessionConfig>,
	) {
		const { session, mock, started, release } = createMentionSession(config);
		const run = session.prompt("go");
		try {
			await started.promise;
			await queue(session);
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		return { session, mock, texts: mock.calls.at(-1)!.context.messages.map(llmText) };
	}

	/** Steers the same words into the busy turn twice in one millisecond, each time with its caller's tag. */
	async function steerSameWordsAtOneTime(session: AgentSession) {
		const now = Date.now();
		const clock = spyOn(Date, "now").mockReturnValue(now);
		try {
			expect(await session.joinActiveTurn("the same words", undefined, { tag: "m-1" })).toBe(true);
			expect(await session.joinActiveTurn("the same words", undefined, { tag: "m-2" })).toBe(true);
		} finally {
			clock.mockRestore();
		}
	}

	function taggedUserRows(sessionManager: SessionManager) {
		return sessionManager
			.getEntries()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []))
			.filter(message => message.tag !== undefined);
	}

	it("saves two inputs with the same words and the same time as two rows, each with its caller's tag", async () => {
		const { session, texts } = await queueWhileBusy(steerSameWordsAtOneTime);
		// The model read both inputs, so the session must save both.
		expect(texts.join("\n").split("the same words").length - 1).toBe(2);
		const rows = taggedUserRows(session.sessionManager);
		expect(rows.map(row => row.tag)).toEqual(["m-1", "m-2"]);
		expect(new Set(rows.map(row => row.timestamp)).size).toBe(1);
	});

	it("keeps both rows and their tags when the session file is saved and opened again", async () => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const { session } = await queueWhileBusy(steerSameWordsAtOneTime, {
			sessionManager: SessionManager.create(tempDir.path(), sessionDir),
		});
		await session.sessionManager.flush();
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		const reopened = await SessionManager.open(file, sessionDir);
		try {
			const rows = taggedUserRows(reopened);
			expect(rows.map(row => row.tag)).toEqual(["m-1", "m-2"]);
			expect(new Set(rows.map(row => row.timestamp)).size).toBe(1);
		} finally {
			await reopened.close();
		}
	});

	// The TUI's `->` queue shorthand while busy, messages held during compaction, RPC
	// steer/follow_up, ACP steering, and extensions' queued sendUserMessage reach the
	// session through these; a mid-stream prompt steer must match an idle prompt (#14093).
	const queueMentionVia = {
		steer: (session: AgentSession, text: string) => session.steer(text),
		followUp: (session: AgentSession, text: string) => session.followUp(text),
		joinActiveTurn: (session: AgentSession, text: string) => session.joinActiveTurn(text),
		"prompt({ streamingBehavior: 'steer' })": (session: AgentSession, text: string) =>
			session.prompt(text, { streamingBehavior: "steer" }),
		"sendUserMessage({ deliverAs: 'steer' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "steer" }),
		"sendUserMessage({ deliverAs: 'followUp' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "followUp" }),
		"sendUserMessage({ deliverAs: 'aside' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "aside" }),
	};
	it.each(Object.keys(queueMentionVia) as (keyof typeof queueMentionVia)[])(
		"a mention queued mid-run through session.%s mints its alias and rides the session-agent notice",
		async method => {
			const { mock } = await queueWhileBusy(async session => {
				await queueMentionVia[method](session, "delegate to ^openai/gpt-test");
				expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");
			});
			expectAnnouncedMention(mock.calls, "delegate to");
		},
	);

	// Plain-first separates the two into batches: the earlier batch must not announce
	// the mention still queued behind it with its own notice. Cross-queue rows deliver
	// the plain steer ahead of a mention whose notice waits in another queue.
	const mention = "delegate to ^openai/gpt-test";
	const plain = "plain other";
	it.each([
		[
			["steer", mention],
			["steer", plain],
		],
		[
			["followUp", mention],
			["followUp", plain],
		],
		[
			["steer", plain],
			["steer", mention],
		],
		[
			["followUp", plain],
			["followUp", mention],
		],
		[
			["followUp", mention],
			["steer", plain],
		],
		[
			["sendUserMessage({ deliverAs: 'aside' })", mention],
			["steer", plain],
		],
	] as const)("messages queued as %j then %j announce the mention once", async (first, second) => {
		const { texts } = await queueWhileBusy(async session => {
			for (const [method, text] of [first, second]) await queueMentionVia[method](session, text);
		});
		const notices = texts.flatMap((text, index) => (text.includes("Now available:") ? [index] : []));
		expect(notices).toEqual([texts.findIndex(text => text.startsWith('delegate to <MDL id="1" agent="m1"')) - 1]);
		expect(texts).toContain(plain);
	});

	it("a reused alias is announced on delivery when the message carrying its notice was withdrawn", async () => {
		const { texts } = await queueWhileBusy(async session => {
			await session.followUp("delegate to ^openai/gpt-test");
			// Reuses `m1`, whose notice rides on the message ahead.
			await session.followUp("again ^openai/gpt-test");
			expect(session.removeQueuedMessage("delegate to ^openai/gpt-test", "followUp")).toBe(true);
		});
		expect(texts.some(text => text.startsWith("delegate to"))).toBe(false);
		expect(texts.some(text => text.startsWith('again <MDL id="1" agent="m1"'))).toBe(true);
		const notices = texts.filter(text => text.includes("Now available:"));
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`m1`");
	});

	it("a mention withdrawn from the queue is announced again when its alias is reused", async () => {
		const { mock } = await queueWhileBusy(async session => {
			await session.followUp("delegate to ^openai/gpt-test");
			// Alt+Up takes the message back to the editor; its notice leaves the queue with it.
			expect(session.clearQueue().followUp).toHaveLength(1);
			await session.followUp("again ^openai/gpt-test");
		});
		expectAnnouncedMention(mock.calls, "again");
	});

	it("an agent-attributed steer keeps its `^` text literal and mints no alias", async () => {
		const { session, texts } = await queueWhileBusy(session =>
			session.steer("relay ^openai/gpt-test", undefined, { attribution: "agent" }),
		);
		expect(session.getSessionAgents().map(agentDef => agentDef.name)).not.toContain("m1");
		expect(texts).toContain("relay ^openai/gpt-test");
		expect(texts.some(text => text.includes("Now available:"))).toBe(false);
	});

	it("a mention in a later item of a queued list mints its alias and rides the session-agent notice", async () => {
		const { session, mock, started, release } = createMentionSession();
		// `=>` with a numbered list on an idle session: the first item starts the turn, the rest queue as follow-ups.
		const run = session.prompt("go", { streamingBehavior: "followUp", followUps: ["delegate to ^openai/gpt-test"] });
		try {
			await started.promise;
			expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		expectAnnouncedMention(mock.calls, "delegate to");
	});
});
