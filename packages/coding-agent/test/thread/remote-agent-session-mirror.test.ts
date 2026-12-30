/**
 * How a worker-homed session's mirror on main (`RemoteAgentSession`) pairs the messages of its message list with
 * those of its entry list, fed the deltas its worker's publisher sends: one object for a message both lists hold,
 * found without reading either list.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, Effort, type ToolResultMessage, type UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { deobfuscateAssistantContent } from "../../src/secrets/message-transform";
import { SecretObfuscator } from "../../src/secrets/obfuscator";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionDisposeOptions, SessionFinalUsage } from "../../src/session/agent-session-types";
import type { SessionEntry, SessionMessageEntry } from "../../src/session/session-entries";
import { SessionManager } from "../../src/session/session-manager";
import { SessionMemory } from "../../src/session/session-memory";
import { emptyMirrorState, RemoteAgentSession, SessionHostClient } from "../../src/thread/remote-agent-session";
import type { RemoteObject } from "../../src/thread/rpc";
import {
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
} from "../../src/thread/session-mirror";
import { SESSION_HOST_SERVE, SessionPublisher } from "../../src/thread/session-publisher";
import { MainSessionBridge } from "../../src/thread/services/agents";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** Messages the history tests append before they measure. */
const HISTORY = 400;
const BASE = 1_700_000_000_000;

/** A publisher no test here calls: every delta below is applied by hand, as the bridge applies the worker's notes. */
const host: RemoteObject<SessionHostProtocol> = {
	id: 1,
	call: () => Promise.reject(new Error("no worker behind this mirror")),
	callSync: () => {
		throw new Error("no worker behind this mirror");
	},
	notify: () => {},
};

function openMirror(messages: AgentMessage[] = []): RemoteAgentSession {
	return new RemoteAgentSession({
		key: "mirror-test",
		home: "w1",
		agentId: "Mirrored",
		host: new SessionHostClient(host),
		state: emptyMirrorState(),
		messages,
	});
}

/** What main receives of `value` in one note: every note is its own structured clone. */
function note<T>(value: T): T {
	return structuredClone(value);
}

function toolResult(index: number, text = `output ${index}`): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${index}`,
		toolName: "bash",
		content: [{ type: "text", text }],
		details: { exitCode: 0 },
		isError: false,
		timestamp: BASE + index,
	};
}

function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: new Date(message.timestamp).toISOString(), message };
}

function textOf(message: AgentMessage | undefined): string {
	if (!message || !("content" in message)) return "";
	const content: unknown = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The messages of the mirror's message entries, in entry order. */
function entryMessages(remote: RemoteAgentSession): AgentMessage[] {
	return remote.sessionManager.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}

/** For each message of the mirror's list, whether the entry at the same place holds that very object. */
function sharedAt(remote: RemoteAgentSession): boolean[] {
	const held = entryMessages(remote);
	return remote.messages.map((message, index) => held[index] === message);
}

/** Reads the mirror made of armed {@link CountedEntry}s. */
interface ReadCounter {
	reads: number;
}

/** A message entry that counts the mirror's reads of its `type` and `message` once armed (after it was applied). */
class CountedEntry implements SessionMessageEntry {
	readonly timestamp: string;
	armed = false;
	#message: AgentMessage;

	constructor(
		readonly id: string,
		readonly parentId: string | null,
		message: AgentMessage,
		readonly counter: ReadCounter,
	) {
		this.timestamp = new Date(message.timestamp).toISOString();
		this.#message = message;
	}

	get type(): "message" {
		if (this.armed) this.counter.reads++;
		return "message";
	}

	get message(): AgentMessage {
		if (this.armed) this.counter.reads++;
		return this.#message;
	}

	set message(message: AgentMessage) {
		this.#message = message;
	}
}

/**
 * Feed `remote` {@link HISTORY} tool results as a publisher flush sends them, the `messages` note ahead of the
 * `entries` note, with counted entries; returns the reads of earlier entries each pair cost.
 */
function appendHistory(remote: RemoteAgentSession, counter: ReadCounter): { entries: CountedEntry[]; reads: number[] } {
	const entries: CountedEntry[] = [];
	const reads: number[] = [];
	for (let index = 0; index < HISTORY; index++) {
		const sent = toolResult(index);
		const entry = new CountedEntry(`e${index}`, index === 0 ? null : `e${index - 1}`, note(sent), counter);
		const before = counter.reads;
		remote.applyMessages({ kind: "append", messages: [note(sent)] });
		remote.applyEntries({ kind: "append", entries: [entry] });
		reads.push(counter.reads - before);
		entry.armed = true;
		entries.push(entry);
	}
	return { entries, reads };
}

describe("worker session mirror: one object for a message both lists hold", () => {
	it("pairs each message sent ahead of its entry with that entry without reading any earlier entry", () => {
		// If this regresses, every message a watched worker subagent appends makes main's UI thread read the
		// whole entry list it mirrors (a flush sends its messages before its entries, so each lookup misses),
		// and a long run costs main time quadratic in its length; or main keeps each message twice.
		const remote = openMirror();
		const counter: ReadCounter = { reads: 0 };
		const { reads } = appendHistory(remote, counter);
		const shared = sharedAt(remote);
		expect({
			pairsReadingEarlierEntries: reads.filter(count => count > 0).length,
			mostEarlierEntryReads: Math.max(...reads),
			unshared: shared.filter(isShared => !isShared).length,
		}).toEqual({ pairsReadingEarlierEntries: 0, mostEarlierEntryReads: 0, unshared: 0 });
	});

	it("reads none of the entries an unwatched history rewrite left for each message appended after it", () => {
		// If this regresses, once a worker subagent's history is rewritten while main does not watch it, every
		// message it appends after makes main read every entry left from the earlier watch.
		const remote = openMirror();
		const counter: ReadCounter = { reads: 0 };
		appendHistory(remote, counter);

		// The rewrite changes one interior result; the entries main kept stay as they were.
		const rewritten = Array.from({ length: HISTORY }, (_, index) =>
			index === 1 ? toolResult(index, "pruned") : toolResult(index),
		);
		remote.applyMessages({ kind: "replace", messages: note(rewritten) });
		const afterReplace = counter.reads;
		for (let index = HISTORY; index < 2 * HISTORY; index++) {
			remote.applyMessages({ kind: "append", messages: [note(toolResult(index))] });
		}
		const appendReads = counter.reads - afterReplace;
		const shared = sharedAt(remote);
		expect({
			appendReads,
			prunedShared: shared[1],
			unchangedUnshared: shared.slice(0, HISTORY).filter((isShared, index) => index !== 1 && !isShared).length,
			appended: remote.messages.length,
		}).toEqual({ appendReads: 0, prunedShared: false, unchangedUnshared: 0, appended: 2 * HISTORY });
	});

	it("shares a catch-up of entries and an entry replace with the messages main holds", () => {
		// If this regresses, a worker subagent main starts watching after it ran holds every message twice on
		// main, once in its message list and once in its entry list, or an entry replace does.
		const remote = openMirror([note(toolResult(0))]);
		for (let index = 1; index < 4; index++)
			remote.applyMessages({ kind: "append", messages: [note(toolResult(index))] });
		const sent = Array.from({ length: 6 }, (_, index) =>
			messageEntry(`e${index}`, index === 0 ? null : `e${index - 1}`, toolResult(index)),
		);

		// The first catch-up brings every entry so far, as a watch's does (a watch applies its catch-up as this
		// entries delta); messages appended unwatched pair with the next one's.
		remote.applyEntries({ kind: "append", entries: note(sent.slice(0, 4)) });
		const firstCatchUp = sharedAt(remote);
		for (let index = 4; index < 6; index++)
			remote.applyMessages({ kind: "append", messages: [note(toolResult(index))] });
		remote.applyEntries({ kind: "append", entries: note(sent.slice(4)) });
		const secondCatchUp = sharedAt(remote);

		const before = [...remote.messages];
		remote.applyEntries({ kind: "replace", entries: note(sent) });
		const replaced = sharedAt(remote);
		expect({
			firstCatchUp,
			secondCatchUp,
			replaced,
			messagesKept: remote.messages.every((message, index) => message === before[index]),
		}).toEqual({
			firstCatchUp: [true, true, true, true],
			secondCatchUp: [true, true, true, true, true, true],
			replaced: [true, true, true, true, true, true],
			messagesKept: true,
		});
	});

	it("keeps an entry shown with its secret restored apart from its message, and pairs equal messages one to one", () => {
		// If this regresses, main's message list of a worker subagent shows a secret the worker restored only
		// for display, or two equal messages share one entry's object while the other entry keeps a copy.
		const remote = openMirror();
		const secret = "sk-mirror-secret-0042";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const masked: AssistantMessage = {
			...createAssistantMessage(`the key is ${obfuscator.obfuscate(secret)}`),
			timestamp: BASE,
		};
		const shown: AssistantMessage = { ...masked, content: deobfuscateAssistantContent(obfuscator, masked.content) };
		remote.applyMessages({ kind: "append", messages: [note(masked)] });
		remote.applyEntries({ kind: "append", entries: [messageEntry("e0", null, note(shown))] });

		// The `entries` note first, as when the entry was recorded before its message reached the published list.
		remote.applyEntries({ kind: "append", entries: [messageEntry("e1", "e0", note(toolResult(1)))] });
		remote.applyMessages({ kind: "append", messages: [note(toolResult(1))] });

		// Two equal messages (same persistence key, same content), then their two entries.
		const twice: UserMessage = { role: "user", content: "again", timestamp: BASE + 2 };
		remote.applyMessages({ kind: "append", messages: [note(twice)] });
		remote.applyMessages({ kind: "append", messages: [note(twice)] });
		remote.applyEntries({ kind: "append", entries: [messageEntry("e2", "e1", note(twice))] });
		remote.applyEntries({ kind: "append", entries: [messageEntry("e3", "e2", note(twice))] });

		const held = entryMessages(remote);
		const messages = remote.messages;
		expect({
			secretShared: held[0] === messages[0],
			entryShowsSecret: textOf(held[0]).includes(secret),
			messageShowsSecret: textOf(messages[0]).includes(secret),
			entryFirstShared: held[1] === messages[1],
			equalEntriesDistinct: held[2] !== held[3],
			equalEntriesHoldMessages: [held[2], held[3]].map(
				message => message !== undefined && messages.includes(message),
			),
		}).toEqual({
			secretShared: false,
			entryShowsSecret: true,
			messageShowsSecret: false,
			entryFirstShared: true,
			equalEntriesDistinct: true,
			equalEntriesHoldMessages: [true, true],
		});
	});

	it("deduplicates equal 50,000-deep messages and keeps unequal ones separate without overflowing the stack", () => {
		// If this regresses, mirroring a worker subagent whose tool result holds deeply nested JSON throws
		// RangeError: Maximum call stack size exceeded inside mirrored-message deduplication.
		const DEPTH = 50_000;
		const buildDeep = (leaf: string, kind: "object" | "array"): unknown => {
			let node: unknown = { leaf };
			for (let i = 0; i < DEPTH; i++) {
				node = kind === "array" ? [node] : { nested: node };
			}
			return node;
		};
		const deepMessage = (index: number, leaf: string, kind: "object" | "array"): ToolResultMessage => ({
			...toolResult(index),
			details: { exitCode: 0, payload: buildDeep(leaf, kind) },
		});

		const remote = openMirror();
		const eqObjMsg = deepMessage(0, "same", "object");
		const eqObjEntry = deepMessage(0, "same", "object");
		const neqObjMsg = deepMessage(1, "left", "object");
		const neqObjEntry = deepMessage(1, "right", "object");
		const eqArrMsg = deepMessage(2, "same", "array");
		const eqArrEntry = deepMessage(2, "same", "array");
		const neqArrMsg = deepMessage(3, "left", "array");
		const neqArrEntry = deepMessage(3, "right", "array");

		// Strict equality: an explicit `undefined` property must stay distinct from a missing key.
		const undefKeyMsg: ToolResultMessage = { ...toolResult(4), details: { exitCode: 0, extra: undefined } };
		const missingKeyEntry: ToolResultMessage = { ...toolResult(4), details: { exitCode: 0 } };

		remote.applyMessages({
			kind: "append",
			messages: [eqObjMsg, neqObjMsg, eqArrMsg, neqArrMsg, undefKeyMsg],
		});
		remote.applyEntries({
			kind: "append",
			entries: [
				messageEntry("e0", null, eqObjEntry),
				messageEntry("e1", "e0", neqObjEntry),
				messageEntry("e2", "e1", eqArrEntry),
				messageEntry("e3", "e2", neqArrEntry),
				messageEntry("e4", "e3", missingKeyEntry),
			],
		});

		expect(sharedAt(remote)).toEqual([true, false, true, false, false]);
	}, 30_000);
});

describe("worker session mirror: the transcript a replay reads", () => {
	it("starts the transcript at the entry the replay names, as a local session does", () => {
		// If this regresses, focusing a large worker-homed session replays its whole history on main.
		const remote = openMirror();
		const prompts: UserMessage[] = Array.from({ length: 4 }, (_, index) => ({
			role: "user",
			content: `prompt ${index}`,
			timestamp: BASE + index,
		}));
		remote.applyMessages({ kind: "append", messages: note(prompts) });
		remote.applyEntries({
			kind: "append",
			entries: note(
				prompts.map((prompt, index) => messageEntry(`e${index}`, index === 0 ? null : `e${index - 1}`, prompt)),
			),
		});
		const transcript = (transcriptFromEntryId?: string) =>
			remote.buildTranscriptSessionContext({ transcriptFromEntryId }).messages.map(textOf);
		expect({ whole: transcript(), fromE2: transcript("e2") }).toEqual({
			whole: ["prompt 0", "prompt 1", "prompt 2", "prompt 3"],
			fromE2: ["prompt 2", "prompt 3"],
		});
	});
});

describe("worker session mirror: the run's final usage over the dispose", () => {
	it("sends the dispose options without the final-usage callback, and calls it with the worker's reply", async () => {
		let sentKeys: string[] | undefined;
		const disposer: RemoteObject<SessionHostProtocol> = {
			id: 2,
			call: ((method: string, ...args: unknown[]) => {
				if (method !== "dispose") return Promise.reject(new Error(`unexpected ${method}`));
				// The encoder would carry a function as a callable handle: the request must hold none.
				sentKeys = Object.keys((args[0] ?? {}) as object);
				return Promise.resolve({ cost: 0.7, subagentCost: 0.1 });
			}) as never,
			callSync: () => {
				throw new Error("no sync call expected");
			},
			notify: () => {},
		};
		const mirror = new RemoteAgentSession({
			key: "dispose-test",
			home: "w1",
			agentId: "Disposed",
			host: new SessionHostClient(disposer),
			state: emptyMirrorState(),
			messages: [],
		});
		const handed: unknown[] = [];
		await mirror.dispose({ ownedJobsEnd: "stop", onFinalUsage: usage => handed.push(usage) });
		expect({ sentKeys, handed }).toEqual({ sentKeys: ["ownedJobsEnd"], handed: [{ cost: 0.7, subagentCost: 0.1 }] });
	});

	it("answers a dispose with the usage its session handed off once the run drained, after a flush", async () => {
		const calls: string[] = [];
		const publisher = {
			session: {
				dispose: async (options?: AgentSessionDisposeOptions) => {
					calls.push(`dispose ${options?.ownedJobsEnd}`);
					options?.onFinalUsage?.({ cost: 0.7, subagentCost: 0.1 });
				},
			},
			flush: () => {
				calls.push("flush");
			},
		};
		const reply = await SESSION_HOST_SERVE.dispose(publisher as never, { ownedJobsEnd: "stop" });
		expect({ reply, calls }).toEqual({ reply: { cost: 0.7, subagentCost: 0.1 }, calls: ["dispose stop", "flush"] });
	});

	it("keeps the worker resident through the pending dispose, whose reply carries the usage", async () => {
		let holds = 0;
		const peer = {
			threadId: "w1",
			link: undefined,
			retain: () => {
				holds++;
				return () => {
					holds--;
				};
			},
		};
		const bridge = new MainSessionBridge(peer as never);
		const answer = Promise.withResolvers<SessionFinalUsage>();
		const disposer: RemoteObject<SessionHostProtocol> = {
			id: 3,
			call: ((method: string) => {
				if (method !== "dispose") return Promise.reject(new Error(`unexpected ${method}`));
				// The worker's publisher posts `closed` as its dispose begins, and the reply comes when the dispose ends.
				queueMicrotask(() => bridge.closed("held"));
				return answer.promise;
			}) as never,
			callSync: () => {
				throw new Error("no sync call expected");
			},
			notify: () => {},
		};
		bridge.opened({
			key: "held",
			host: new SessionHostClient(disposer),
			state: emptyMirrorState(),
			messages: [],
		} as never);
		const mirror = bridge.session("held");
		if (!mirror) throw new Error("the bridge holds no mirror");
		const handed: unknown[] = [];
		const disposing = mirror.dispose({ onFinalUsage: usage => handed.push(usage) });
		await Bun.sleep(0);
		const closedBeforeReply = { holds, open: bridge.session("held") !== undefined };
		answer.resolve({ cost: 0.7, subagentCost: 0 });
		await disposing;
		await Bun.sleep(0);
		// One hold before the reply: the pending command's. The bridge released the open session's at `closed`, and
		// the command's ends with the reply, which carries the usage.
		expect({ closedBeforeReply, after: holds, handed }).toEqual({
			closedBeforeReply: { holds: 1, open: false },
			after: 0,
			handed: [{ cost: 0.7, subagentCost: 0 }],
		});
	});
});

describe("worker session mirror: a session transition's hold", () => {
	// If this regresses, main's view of a worker session shows a switch's staged adoption (its effort) and the journal
	// it moves to (leaf, name) while the switch still holds the conversation readers are given: before it commits,
	// and for a switch that then rolls back, never.
	it("a watched mirror during a held adoption sees the published selection's effort, leaf and name, not the agent's", async () => {
		using dir = TempDir.createSync("@mirror-held-adoption-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected the bundled model anthropic/claude-sonnet-4-5");
		const request = (text: string): UserMessage => ({ role: "user", content: text, timestamp: BASE });
		// The target records another effort and its own name.
		const target = SessionManager.create(dir.path(), dir.join("target"));
		target.appendModelChange("anthropic/claude-sonnet-4-5");
		target.appendThinkingLevelChange(Effort.High, Effort.High);
		target.appendMessage(request("the target's request"));
		await target.setSessionName("the target", "user");
		await target.ensureOnDisk();
		const targetFile = target.getSessionFile()!;
		await target.close();
		const manager = SessionManager.create(dir.path(), dir.join("departing"));
		manager.appendModelChange("anthropic/claude-sonnet-4-5");
		manager.appendMessage(request("the departing session's request"));
		await manager.setSessionName("the departing session", "user");
		await manager.ensureOnDisk();
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
		});
		session.setThinkingLevel(Effort.Low);
		const departingLeaf = manager.getLeafId();
		// The view main receives, as the publisher's view and view-patch notes build it.
		const view: { agentEffort?: unknown; leafId?: unknown; sessionName?: unknown } = {};
		const link: RemoteObject<SessionBridgeProtocol> = {
			id: 1,
			call: () => Promise.reject(new Error("nothing answers on this link")),
			callSync: () => {
				throw new Error("nothing answers on this link");
			},
			notify: (method: string, ...args: unknown[]) => {
				if (method === "view" || method === "viewPatch") Object.assign(view, note(args[1]));
			},
		} as never;
		const publisher = new SessionPublisher(session, new SessionBridgeClient(link));
		const inHold = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const reset = SessionMemory.prototype.resetContextForNewTranscript;
		let once = true;
		const memory = spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementation(
			async function (this: SessionMemory) {
				if (once) {
					once = false;
					inHold.resolve();
					await release.promise;
				}
				return reset.call(this);
			},
		);
		const seen = () => ({ effort: view.agentEffort, leaf: view.leafId, name: view.sessionName });
		try {
			publisher.watch(true);
			const before = seen();
			const switching = session.switchSession(targetFile);
			await Promise.race([
				inHold.promise,
				switching.then(() => {
					throw new Error("unreached: the switch's hold");
				}),
			]);
			publisher.flush();
			const during = {
				view: seen(),
				// The control: the agent holds the adoption the switch staged, and the manager the journal it moves to.
				agent: session.agent.state.thinkingLevel,
				manager: { leaf: manager.getLeafId() === departingLeaf, name: manager.getSessionName() },
			};
			release.resolve();
			expect(await switching).toBe(true);
			publisher.flush();
			expect({ before, during, after: seen() }).toEqual({
				before: { effort: Effort.Low, leaf: departingLeaf, name: "the departing session" },
				during: {
					view: { effort: Effort.Low, leaf: departingLeaf, name: "the departing session" },
					agent: Effort.High,
					manager: { leaf: false, name: "the target" },
				},
				after: { effort: Effort.High, leaf: session.sessionManager.getLeafId(), name: "the target" },
			});
		} finally {
			release.resolve();
			memory.mockRestore();
			publisher.close();
			await session.dispose();
		}
	});
});
