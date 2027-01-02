import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { randomBytes } from "node:crypto";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { sessionResolveContext } from "@oh-my-pi/pi-coding-agent/internal-urls/context";
import { HistoryProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/history-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/** The test model's window and the compaction threshold the settings pin under it. */
const WINDOW = 200_000;
const THRESHOLD = 150_000;

function testSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"compaction.thresholdTokens": THRESHOLD,
		"retry.enabled": false,
		"todo.enabled": false,
		...overrides,
	});
	settings.setModelRole("default", "openai/gpt-test");
	return settings;
}

/** Text the tokenizer cannot pack: about two characters per token. */
const noise = (chars: number) =>
	randomBytes(Math.ceil(chars / 2))
		.toString("hex")
		.slice(0, chars);

/** A subscription event, as the Envoy plugin hands one over. */
function checkEvent(index: number, chars: number) {
	return {
		customType: "envoy-message",
		content: `envoy:\n  from: github\n  repo: acme/widgets\n  kind: check_run\n  at: 2027-01-02T05:00:00Z\n  id: ev-${index}\n\nEVENT_${index}_START ${noise(chars)}`,
		display: true,
		details: { event_id: `ev-${index}`, envoyCard: `card-${index}`, handOver: true, wake: false },
		attribution: "agent" as const,
	};
}

/** A direct message to this session. */
function directMessage(body: string) {
	return {
		customType: "envoy-message",
		content: `envoy:\n  to: you (s1)\n  from: Peer\n  at: 2027-01-02T05:00:00Z\n  id: direct-1\n\n${body}`,
		display: true,
		details: { event_id: "direct-1", envoyCard: "card-direct", handOver: true, wake: true },
		attribution: "agent" as const,
	};
}

function textOf(message: Context["messages"][number]): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The ids of the events whose line is in the session file, delivered or stored whole. */
function storedEventIds(manager: SessionManager): string[] {
	const ids: string[] = [];
	for (const entry of manager.getEntries()) {
		if (entry.type !== "custom_message" || entry.customType !== "envoy-message") continue;
		const details = entry.details as { event_id?: string } | undefined;
		if (details?.event_id) ids.push(details.event_id);
	}
	return ids;
}

function toolSessionFor(manager: SessionManager, cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "read", path: path.join(cwd, "artifacts", "read.log") }),
		settings: Settings.isolated(),
		sessionManager: manager,
		getSessionId: () => manager.getSessionId(),
	} as ToolSession;
}

async function readQueued(manager: SessionManager, cwd: string, url: string): Promise<string> {
	const handler = new HistoryProtocolHandler();
	const resource = await handler.resolve(parseInternalUrl(url), sessionResolveContext(toolSessionFor(manager, cwd)));
	return resource.content;
}

const READ_URL = /history:\/\/current\/queued\/[\w-]+/;

/** Whether `run` settles within 20 s. */
async function ends(run: Promise<unknown>): Promise<boolean> {
	const limit = Promise.withResolvers<boolean>();
	const timer = setTimeout(() => limit.resolve(false), 20_000);
	try {
		return await Promise.race([run.then(() => true), limit.promise]);
	} finally {
		clearTimeout(timer);
	}
}

describe("AgentSession queued messages fit the window", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-queued-flood-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * A session whose first model call runs the `hold` tool, which calls `during` and then ends; later calls follow
	 * `responses`, then answer "ok". A request over the window fails as a provider refuses one.
	 */
	function createSession(options: {
		during: (session: AgentSession) => Promise<void>;
		responses?: MockHandler[];
		manager?: SessionManager;
		settings?: Settings;
		/** Usage the first model call reports. */
		firstUsage?: { input: number; output: number };
	}) {
		const made: { session?: AgentSession } = {};
		const tool: AgentTool = {
			name: "hold",
			label: "Hold",
			description: "Lets messages queue",
			parameters: type({}),
			execute: async () => {
				await options.during(made.session!);
				return { content: [{ type: "text", text: "HOLD_DONE" }] };
			},
		};
		const fits = (
			context: Context,
			answer: () => ReturnType<Extract<MockHandler, (...args: never[]) => unknown>>,
		) => {
			const tokens = made.session!.agent.tokenizer.countMessages(context.messages as AgentMessage[]);
			if (tokens > WINDOW)
				return { stopReason: "error" as const, errorMessage: `prompt is too long: ${tokens} tokens` };
			return answer();
		};
		const responses: MockHandler[] = [
			{
				content: [{ type: "toolCall", id: "hold-1", name: "hold", arguments: {} }],
				...(options.firstUsage && { usage: options.firstUsage }),
			},
			...(options.responses ?? []).map(
				(handler): MockHandler =>
					context =>
						fits(context, () => (typeof handler === "function" ? handler(context) : handler)),
			),
		];
		const mock: MockModel = createMockModel({
			provider: "openai",
			id: "gpt-test",
			contextWindow: WINDOW,
			responses,
			handler: context => fits(context, () => ({ content: ["ok"] })),
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [tool], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const created = new AgentSession({
			agent,
			sessionManager: options.manager ?? SessionManager.inMemory(tempDir.path()),
			settings: options.settings ?? testSettings(),
			modelRegistry,
			toolRegistry: new Map([[tool.name, tool]]),
		});
		made.session = created;
		session = created;
		return { session: created, mock };
	}

	const requestTokens = (current: AgentSession, mock: MockModel, index: number) =>
		current.agent.tokenizer.countMessages(mock.calls[index]!.context.messages as AgentMessage[]);

	it("loses none of 60 messages of 120 kB that arrive during a compaction, and the next turn ends", async () => {
		const ids = Array.from({ length: 60 }, (_, index) => index);
		const current: { session?: AgentSession; queue?: IrcBridge } = {};
		// The session's queue, to read what still waits in it at the end.
		const drain = IrcBridge.prototype.drainPending;
		spyOn(IrcBridge.prototype, "drainPending").mockImplementation(function (this: IrcBridge, options) {
			current.queue = this;
			return drain.call(this, options);
		});
		let arrived = false;
		const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => {
			if (!arrived) {
				arrived = true;
				for (const index of ids) {
					await current.session!.sendCustomMessage(checkEvent(index, 120_000), { deliverAs: "aside" });
				}
			}
			return {
				summary: "COMPACTED",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			};
		});
		const { session, mock } = createSession({
			during: async () => {},
			// The first call reports a context over the threshold: the run compacts when its turn ends.
			firstUsage: { input: 25_000, output: 100 },
			settings: testSettings({
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.midTurnEnabled": true,
				"compaction.thresholdTokens": 20_000,
				"compaction.thresholdPercent": -1,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			}),
		});
		current.session = session;
		// A run whose every request is over the window never ends: that is the fault this row catches.
		expect(await ends(session.prompt("go").then(() => session.waitForIdle()))).toBe(true);

		for (let index = 1; index < mock.calls.length; index++) {
			expect(requestTokens(session, mock, index)).toBeLessThan(WINDOW);
		}
		const last = session.agent.state.messages.findLast(message => message.role === "assistant");
		expect(last?.role === "assistant" ? last.stopReason : undefined).toBeOneOf(["stop", "toolUse"]);
		// One compaction: none follows because of the queued messages.
		expect(compact).toHaveBeenCalledTimes(1);
		// Each message is in a request, still in the queue, or stored behind a digest: checked by id, a lost one named.
		const requests = mock.calls.slice(1).map(call => call.context.messages.map(textOf).join("\n"));
		const queued = JSON.stringify(current.queue?.peekPending() ?? []);
		const urls = new Set(
			requests.flatMap(request => [...request.matchAll(new RegExp(READ_URL, "g"))].map(m => m[0])),
		);
		const stored = (
			await Promise.all([...urls].map(url => readQueued(session.sessionManager, tempDir.path(), url)))
		).join("\n");
		const lost = ids.filter(index => {
			const marker = `EVENT_${index}_START`;
			return (
				!requests.some(request => request.includes(marker)) && !queued.includes(marker) && !stored.includes(marker)
			);
		});
		expect(lost.map(index => `ev-${index}`)).toEqual([]);
		expect(new Set(storedEventIds(session.sessionManager)).size).toBe(60);
	});

	it("keeps the next request under the window when 60 events of 120 kB queue during a step, and stores all", async () => {
		const { session, mock } = createSession({
			during: async current => {
				for (let index = 0; index < 60; index++) {
					await current.sendCustomMessage(checkEvent(index, 120_000), { deliverAs: "aside" });
				}
			},
		});
		await session.prompt("go");
		await session.waitForIdle();

		expect(mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(requestTokens(session, mock, 1)).toBeLessThan(WINDOW);
		const last = session.agent.state.messages.findLast(message => message.role === "assistant");
		expect(last?.role === "assistant" && last.stopReason).toBe("stop");
		expect(new Set(storedEventIds(session.sessionManager)).size).toBe(60);

		const sent = mock.calls[1]!.context.messages.map(textOf).join("\n");
		const url = READ_URL.exec(sent)?.[0];
		expect(url).toBeDefined();
		const document = await readQueued(session.sessionManager, tempDir.path(), url!);
		for (let index = 0; index < 60; index++) {
			const marker = `EVENT_${index}_START`;
			expect(sent.includes(marker) || document.includes(marker)).toBe(true);
		}
	});

	/** The ids among `ids` that are in no request, not in the queue and not stored behind a digest. */
	async function lostIds(current: AgentSession, mock: MockModel, ids: readonly number[], queue?: IrcBridge) {
		const requests = mock.calls.slice(1).map(call => call.context.messages.map(textOf).join("\n"));
		const urls = new Set(
			requests.flatMap(request => [...request.matchAll(new RegExp(READ_URL, "g"))].map(m => m[0])),
		);
		// A digest written after a refused write names its stored entries one by one.
		for (const request of requests) {
			const named = /history:\/\/current\/queued\/<entry id>`; entries: ([^.\n]+)\./.exec(request)?.[1];
			for (const id of named?.split(", ") ?? []) urls.add(`history://current/queued/${id}`);
		}
		const stored = (
			await Promise.all([...urls].map(url => readQueued(current.sessionManager, tempDir.path(), url)))
		).join("\n");
		const queued = JSON.stringify(queue?.peekPending() ?? []);
		return ids
			.filter(index => {
				const marker = `EVENT_${index}_START`;
				return (
					!requests.some(request => request.includes(marker)) &&
					!queued.includes(marker) &&
					!stored.includes(marker)
				);
			})
			.map(index => `ev-${index}`);
	}

	it("delivers the drained records as before when the session moved while the step waited to store", async () => {
		const ids = Array.from({ length: 30 }, (_, index) => index);
		let moved = false;
		const drain = IrcBridge.prototype.drainPending;
		spyOn(IrcBridge.prototype, "drainPending").mockImplementation(function (this: IrcBridge, options) {
			const records = drain.call(this, options);
			// After the step read the session id, before its wait to store ends.
			if (records.length > 0 && !moved) queueMicrotask(() => (moved = true));
			return records;
		});
		const { session, mock } = createSession({
			during: async current => {
				for (const index of ids)
					await current.sendCustomMessage(checkEvent(index, 120_000), { deliverAs: "aside" });
			},
		});
		const own = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(session), "sessionId")!.get!;
		Object.defineProperty(session, "sessionId", {
			configurable: true,
			get(this: AgentSession) {
				return moved ? "another-session" : own.call(this);
			},
		});
		const unmove = setInterval(() => {
			if (moved) {
				Reflect.deleteProperty(session, "sessionId");
				clearInterval(unmove);
			}
		}, 0);
		await ends(session.prompt("go").then(() => session.waitForIdle()));
		clearInterval(unmove);
		expect(await lostIds(session, mock, ids)).toEqual([]);
	});

	it("stores none twice and loses none when a write fails halfway", async () => {
		const ids = Array.from({ length: 30 }, (_, index) => index);
		const { session, mock } = createSession({
			during: async current => {
				for (const index of ids)
					await current.sendCustomMessage(checkEvent(index, 120_000), { deliverAs: "aside" });
			},
		});
		const append = session.sessionManager.appendCustomMessage.bind(session.sessionManager);
		let excluded = 0;
		spyOn(session.sessionManager, "appendCustomMessage").mockImplementation(message => {
			if (message.excludeFromContext && ++excluded === 5) throw new Error("the store refused the write");
			return append(message);
		});
		await ends(session.prompt("go").then(() => session.waitForIdle()));

		expect(await lostIds(session, mock, ids)).toEqual([]);
		const storedIds = session.sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom_message" && entry.customType === "envoy-message" && entry.excludeFromContext
					? [(entry.details as { event_id: string }).event_id]
					: [],
			);
		expect(storedIds).toHaveLength(4);
		const requests = mock.calls.slice(1).map(call => call.context.messages.map(textOf).join("\n"));
		for (const id of storedIds) {
			const marker = `EVENT_${id.slice(3)}_START`;
			expect(requests.some(request => request.includes(marker))).toBe(false);
		}
		// The digest names each stored entry, and each reads on its own.
		const entryUrl = /history:\/\/current\/queued\/<entry id>`; entries: ([^.\n]+)\./.exec(requests.join("\n"));
		const entries = entryUrl?.[1]?.split(", ") ?? [];
		expect(entries).toHaveLength(4);
		expect(
			await readQueued(session.sessionManager, tempDir.path(), `history://current/queued/${entries[0]}`),
		).toContain("_START");
	});

	it("ends the line of every stored card, as a sender that counts on message_end needs", async () => {
		const ids = Array.from({ length: 30 }, (_, index) => index);
		const { session } = createSession({
			during: async current => {
				for (const index of ids)
					await current.sendCustomMessage(checkEvent(index, 120_000), { deliverAs: "aside" });
			},
		});
		const ended = new Map<string, number>();
		session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "custom") return;
			if (event.message.customType !== "envoy-message") return;
			const id = (event.message.details as { event_id?: string } | undefined)?.event_id;
			if (id) ended.set(id, (ended.get(id) ?? 0) + 1);
		});
		await ends(session.prompt("go").then(() => session.waitForIdle()));
		expect(ids.filter(index => !ended.has(`ev-${index}`)).map(index => `ev-${index}`)).toEqual([]);
		// One end per card, or two for the one card both stored whole and shown cut.
		expect([...ended.values()].filter(count => count > 1).length).toBeLessThanOrEqual(1);
	});

	it("delivers a person's message whole from the middle of 1,200 small events", async () => {
		const { session, mock } = createSession({
			during: async current => {
				for (let index = 0; index < 600; index++) {
					await current.sendCustomMessage(checkEvent(index, 2_000), { deliverAs: "aside" });
				}
				await current.sendUserMessage("PERSON_IN_THE_MIDDLE asks for the build status", { deliverAs: "aside" });
				for (let index = 600; index < 1_200; index++) {
					await current.sendCustomMessage(checkEvent(index, 2_000), { deliverAs: "aside" });
				}
			},
		});
		await session.prompt("go");
		await session.waitForIdle();

		expect(requestTokens(session, mock, 1)).toBeLessThan(WINDOW);
		const sent = mock.calls[1]!.context.messages.map(textOf).join("\n");
		expect(sent).toContain("PERSON_IN_THE_MIDDLE asks for the build status");
		expect(sent).toMatch(READ_URL);
		expect(new Set(storedEventIds(session.sessionManager)).size).toBe(1_200);
	});

	it("shows the beginning of one direct message larger than the room and keeps it whole in the file", async () => {
		const body = `DIRECT_START ${noise(1_200_000)} DIRECT_END`;
		const { session, mock } = createSession({
			during: async current => {
				await current.sendCustomMessage(directMessage(body), { deliverAs: "aside" });
			},
		});
		await session.prompt("go");
		await session.waitForIdle();

		expect(requestTokens(session, mock, 1)).toBeLessThan(WINDOW);
		const sent = mock.calls[1]!.context.messages.map(textOf).join("\n");
		expect(sent).toContain("DIRECT_START");
		expect(sent).not.toContain("DIRECT_END");
		const url = READ_URL.exec(sent)?.[0];
		expect(url).toBeDefined();
		expect(await readQueued(session.sessionManager, tempDir.path(), url!)).toContain("DIRECT_END");
	});

	it("changes nothing for a few normal messages", async () => {
		const { session, mock } = createSession({
			during: async current => {
				await current.sendCustomMessage(checkEvent(1, 200), { deliverAs: "aside" });
				await current.sendCustomMessage(directMessage("FEW_DIRECT"), { deliverAs: "aside" });
				await current.sendUserMessage("FEW_PERSON", { deliverAs: "aside" });
			},
		});
		await session.prompt("go");
		await session.waitForIdle();

		const texts = mock.calls[1]!.context.messages.map(textOf);
		const at = texts.findIndex(text => text.includes("EVENT_1_START"));
		expect(at).toBeGreaterThan(-1);
		expect(texts[at + 1]).toContain("FEW_DIRECT");
		expect(texts[at + 2]).toContain("FEW_PERSON");
		expect(texts.join("\n")).not.toMatch(READ_URL);
		const entries = session.sessionManager.getEntries();
		expect(entries.some(entry => entry.type === "custom" && entry.customType === "queued-index")).toBe(false);
		expect(entries.some(entry => entry.type === "custom_message" && entry.excludeFromContext)).toBe(false);
	});

	it("keeps the context under the threshold when 46 batches of 131 kB come one per step", async () => {
		let batch = 0;
		const during = async (current: AgentSession) => {
			await current.sendCustomMessage(checkEvent(batch * 2, 65_500), { deliverAs: "aside" });
			await current.sendCustomMessage(checkEvent(batch * 2 + 1, 65_500), { deliverAs: "aside" });
			batch++;
		};
		const step: MockHandler = { content: [{ type: "toolCall", name: "hold", arguments: {} }] };
		const { session, mock } = createSession({ during, responses: Array.from({ length: 45 }, () => step) });
		await session.prompt("go");
		await session.waitForIdle();

		expect(batch).toBe(46);
		for (let index = 1; index < mock.calls.length; index++) {
			expect(requestTokens(session, mock, index)).toBeLessThan(THRESHOLD);
		}
		expect(new Set(storedEventIds(session.sessionManager)).size).toBe(92);
		const last = session.agent.state.messages.findLast(message => message.role === "assistant");
		expect(last?.role === "assistant" && last.stopReason).toBe("stop");
	});

	it("reads the stored messages after a restart", async () => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const manager = SessionManager.create(tempDir.path(), sessionDir);
		const { session, mock } = createSession({
			manager,
			during: async current => {
				for (let index = 0; index < 20; index++) {
					await current.sendCustomMessage(checkEvent(index, 120_000), { deliverAs: "aside" });
				}
			},
		});
		await session.prompt("go");
		await session.waitForIdle();
		const url = READ_URL.exec(mock.calls[1]!.context.messages.map(textOf).join("\n"))?.[0];
		expect(url).toBeDefined();
		await manager.flush();
		const file = manager.getSessionFile()!;
		await session.dispose();
		const reopened = await SessionManager.open(file, sessionDir);
		const document = await readQueued(reopened, tempDir.path(), url!);
		const stored = reopened.buildSessionContext().messages;
		// What the file keeps whole stays out of the rebuilt context's token count.
		expect(session.agent.tokenizer.countMessages(stored)).toBeLessThan(WINDOW);
		expect(document.match(/^## \d+\. /gm)?.length ?? 0).toBeGreaterThan(0);
		for (const match of document.matchAll(/EVENT_(\d+)_START/g)) expect(Number(match[1])).toBeLessThan(20);
		await reopened.close();
	});
});
