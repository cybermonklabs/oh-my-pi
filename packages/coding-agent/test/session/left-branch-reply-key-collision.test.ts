/**
 * A reply whose journal write waited past a `/tree` move is written on the branch the move left. A write skips only a
 * reply that branch already holds as the same reply: the same persistence key, the same content, the same error text
 * and the same stamp of whether it came from outside the agent's runs. Two different replies share the key when they
 * come in one millisecond from one model, with one stop reason and no response id. The branch the move left must then
 * hold both, each with its own stamp: dropped, the deferred reply is gone from the journal, and the result of its call
 * follows the other reply.
 *
 * Each row first stores the reply the left branch holds, then holds the deferred reply's journal write on its request
 * capture, moves the leaf to A's first turn, and ends the capture. The collision rows assert that the two keys agree,
 * so they cannot pass without a collision; the control rows give the two replies two keys. Both directions are built:
 * the deferred reply is from outside the runs (an external event's `message_end`), or it is a run's own reply (a
 * prompt answered by the agent's stream). The held reply has the other origin with other text (the content and the
 * stamp tell them apart) or the same text (only the stamp does), or the same origin with other text (only the content
 * does). The same origin and the same text would be the deferred reply itself.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ProviderRequestCapture } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isReplyOutsideRuns } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	pendingRequestCaptures,
	ProviderRequestCaptureTurn,
} from "@oh-my-pi/pi-coding-agent/session/provider-request-capture";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { A_ROOT, A_WHOLE, bounded, outcomeOf, writeJournal } from "../helpers/transition-journals";

/** The text of the reply whose journal write waits past the move. */
const DEFERRED = "MARK_DEFERRED_REPLY";
/** The text of the other reply, the one the left branch already holds, unless it has the deferred reply's text. */
const HELD = "MARK_REPLY_THE_LEFT_BRANCH_HOLDS";
/** The text of the result of the deferred reply's call. */
const RESULT = "MARK_RESULT_OF_THE_DEFERRED_CALL";

/**
 * What the reply the left branch holds shares with the deferred reply: its key and other text, its key and its text,
 * or another key.
 */
type Shape = "other text" | "same text" | "another key";

/** Rows whose deferred reply is from outside the runs: the held reply, whether it is from outside too, its shape. */
const OUTSIDE_REPLY_ROWS = [
	["a run's reply with its key and other text", false, "other text"],
	["a run's reply with its key and its text", false, "same text"],
	["a run's reply with another key (control)", false, "another key"],
	["another reply from outside the runs with its key and other text", true, "other text"],
	["another reply from outside the runs with another key (control)", true, "another key"],
] as const;

/** Rows whose deferred reply is a run's own reply: the held reply, whether it is from outside the runs, its shape. */
const RUN_REPLY_ROWS = [
	["a reply from outside the runs with its key and other text", true, "other text"],
	["a reply from outside the runs with its key and its text", true, "same text"],
	["a reply from outside the runs with another key (control)", true, "another key"],
	["another run's reply with its key and other text", false, "other text"],
	["another run's reply with another key (control)", false, "another key"],
] as const;

/** The reply the left branch holds, made from `deferred` as `shape` says, before either reply has a stamp. */
function heldBeside(deferred: AssistantMessage, shape: Shape): AssistantMessage {
	return {
		...deferred,
		timestamp: shape === "another key" ? deferred.timestamp - 1 : deferred.timestamp,
		content: shape === "same text" ? structuredClone(deferred.content) : [{ type: "text", text: HELD }],
	};
}

/** The text blocks of `message`, joined. */
function textOf(message: AgentMessage): string {
	if (message.role !== "assistant" && message.role !== "toolResult") return "";
	let text = "";
	for (const block of message.content) if (block.type === "text") text += block.text;
	return text;
}

/** The entry of the user turn that says `text`. */
function entryOf(session: AgentSession, text: string): string {
	const entry = session.sessionManager
		.getEntries()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected the turn ${text}`);
	return entry.id;
}

/**
 * The stored replies with one of `keys`, in journal order: each one's text, whether it is stamped as from outside the
 * agent's runs, and where it stands to the branch `/tree` left at `leftLeaf`: on it, written next on it, or elsewhere.
 */
function storedAround(manager: SessionManager, keys: readonly (string | undefined)[], leftLeaf: string | null) {
	const wanted = new Set(keys.filter(key => key !== undefined));
	const left = new Set<string>(leftLeaf === null ? [] : manager.getBranch(leftLeaf).map(entry => entry.id));
	return manager.getEntries().flatMap(entry => {
		if (entry.type !== "message") return [];
		const key = sessionMessagePersistenceKey(entry.message);
		if (key === undefined || !wanted.has(key)) return [];
		const at = left.has(entry.id) ? "on the left branch" : entry.parentId === leftLeaf ? "next on it" : "elsewhere";
		return [{ text: textOf(entry.message), outside: isReplyOutsideRuns(entry.message), at }];
	});
}

describe("a reply written on the branch /tree left keeps a different reply with its persistence key", () => {
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const openSessions: AgentSession[] = [];
	const openManagers: SessionManager[] = [];

	beforeAll(async () => {
		sharedDir = TempDir.createSync("@omp-left-branch-key-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});

	afterEach(async () => {
		for (const session of openSessions.splice(0)) await session.dispose();
		for (const manager of openManagers.splice(0)) await manager.close();
		await AgentLifecycleManager.global().dispose();
	});

	/** The main agent's real session running journal A (both A turns), built as `omp --resume` builds one. */
	async function openA(tempDir: TempDir): Promise<AgentSession> {
		const a = await writeJournal(tempDir.join("a"), tempDir.path(), A_WHOLE);
		const sessionManager = await SessionManager.open(a, path.dirname(a), new FileSessionStorage(), {
			suppressBreadcrumb: true,
			throwIfMissing: true,
		});
		openManagers.push(sessionManager);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
		});
		openSessions.push(session);
		return session;
	}

	/** A request capture that holds the journal write of the reply it is put on (`hold`) until `release`. */
	function heldWrite(session: AgentSession) {
		const waiting = Promise.withResolvers<void>();
		const go = Promise.withResolvers<ProviderRequestCapture>();
		class HeldCapture extends ProviderRequestCaptureTurn {
			override finish(): Promise<ProviderRequestCapture> {
				waiting.resolve();
				return go.promise;
			}
		}
		return {
			hold: (reply: AssistantMessage) => {
				pendingRequestCaptures.set(reply, new HeldCapture(session.sessionManager, ""));
			},
			/** `entered` once the reply's journal write waits on the capture, `timed out` if it never does. */
			entered: () => bounded(waiting.promise.then(() => "entered")),
			release: () => go.resolve({ status: "UNCAPTURED", reason: "the test ended the capture" }),
		};
	}

	/** Moves the leaf to A's first turn, as `/tree` does when a person selects it; the old leaf is left behind. */
	async function moveToFirstTurn(session: AgentSession, requireIdle: boolean): Promise<void> {
		const leaf = session.sessionManager.getLeafId();
		const moved = await bounded(
			outcomeOf(session.navigateTree(entryOf(session, A_ROOT), { requireIdle, origin: "outside" })),
		);
		expect(moved).toMatch(/^ran: .*"cancelled":false/);
		expect(session.sessionManager.getLeafId()).not.toBe(leaf);
	}

	/** Stores `held` on the session's branch: from outside the runs (the session stamps it) or as a run's reply is. */
	async function storeHeld(session: AgentSession, held: AssistantMessage, outside: boolean): Promise<void> {
		if (outside) {
			session.agent.emitExternalEvent({ type: "message_end", message: held });
			await session.settleInFlightMessagePersistence();
			return;
		}
		session.agent.appendMessage(held);
		session.sessionManager.appendMessage(held);
	}

	it.each(OUTSIDE_REPLY_ROWS)(
		"a reply from outside the runs kept through /tree is written beside %s",
		async (_case, heldOutside, shape) => {
			using tempDir = TempDir.createSync("@omp-left-branch-key-outside-");
			const session = await openA(tempDir);
			const manager = session.sessionManager as SessionManager;
			const model = session.model;
			if (!model) throw new Error("Expected the session's model");
			const callId = "call_of_the_deferred_reply";
			const deferred: AssistantMessage = {
				...createAssistantMessage(DEFERRED),
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: "toolUse",
			};
			deferred.content.push({ type: "toolCall", id: callId, name: "read", arguments: { path: "fixture" } });
			const held = heldBeside(deferred, shape);
			await storeHeld(session, held, heldOutside);
			const leftLeaf = manager.getLeafId();
			const write = heldWrite(session);
			write.hold(deferred);
			session.agent.emitExternalEvent({ type: "message_end", message: deferred });
			try {
				expect(await write.entered()).toBe("entered");
				await moveToFirstTurn(session, true);
			} finally {
				write.release();
			}
			await session.settleInFlightMessagePersistence();
			session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					role: "toolResult",
					toolCallId: callId,
					toolName: "read",
					content: [{ type: "text", text: RESULT }],
					isError: false,
					timestamp: Date.now(),
				},
			});
			await session.settleInFlightMessagePersistence();
			await manager.flush();

			const keys = [sessionMessagePersistenceKey(held), sessionMessagePersistenceKey(deferred)];
			expect(keys[0] === keys[1]).toBe(shape !== "another key");
			expect(storedAround(manager, keys, leftLeaf)).toEqual([
				{ text: shape === "same text" ? DEFERRED : HELD, outside: heldOutside, at: "on the left branch" },
				{ text: DEFERRED, outside: true, at: "next on it" },
			]);
			// The result answers the deferred reply's call: it follows that reply, not the held one.
			const resultParents = manager.getEntries().flatMap(entry => {
				if (entry.type !== "message" || textOf(entry.message) !== RESULT || entry.parentId === null) return [];
				const parent = manager.getEntry(entry.parentId);
				if (parent?.type !== "message") return [];
				return [{ text: textOf(parent.message), outside: isReplyOutsideRuns(parent.message) }];
			});
			expect(resultParents).toEqual([{ text: DEFERRED, outside: true }]);
		},
	);

	it.each(RUN_REPLY_ROWS)(
		"a run's own reply kept through /tree is written beside %s",
		async (_case, heldOutside, shape) => {
			using tempDir = TempDir.createSync("@omp-left-branch-key-run-");
			const session = await openA(tempDir);
			const manager = session.sessionManager as SessionManager;
			const model = session.model;
			if (!model) throw new Error("Expected the session's model");
			const run: AssistantMessage = {
				...createAssistantMessage(DEFERRED),
				api: model.api,
				provider: model.provider,
				model: model.id,
			};
			const held = heldBeside(run, shape);
			await storeHeld(session, held, heldOutside);
			session.agent.streamFn = () => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: run });
					stream.push({ type: "done", reason: "stop", message: run });
				});
				return stream;
			};
			// The run's `message_end` carries a copy of the streamed reply: the capture goes on that copy, the one the
			// session writes.
			const write = heldWrite(session);
			const seen: { reply?: AssistantMessage } = {};
			const unsubscribe = session.agent.subscribe(event => {
				if (seen.reply || event.type !== "message_end" || event.message.role !== "assistant") return;
				seen.reply = event.message;
				write.hold(event.message);
			});
			const prompting = outcomeOf(session.prompt("go"));
			let leftLeaf: string | null = null;
			try {
				expect(await write.entered()).toBe("entered");
				leftLeaf = manager.getLeafId();
				// The run may still be ending while its reply's write waits, so the move does not ask for an idle session.
				await moveToFirstTurn(session, false);
			} finally {
				write.release();
				unsubscribe();
			}
			expect(await bounded(prompting)).not.toBe("timed out");
			await session.settleInFlightMessagePersistence();
			await manager.flush();

			const keys = [sessionMessagePersistenceKey(held), seen.reply && sessionMessagePersistenceKey(seen.reply)];
			expect(keys[0] === keys[1]).toBe(shape !== "another key");
			expect(storedAround(manager, keys, leftLeaf)).toEqual([
				{ text: shape === "same text" ? DEFERRED : HELD, outside: heldOutside, at: "on the left branch" },
				{ text: DEFERRED, outside: false, at: "next on it" },
			]);
		},
	);
});
