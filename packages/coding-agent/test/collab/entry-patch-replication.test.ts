/**
 * Contract: a field the host sets on an entry its guests already hold (an
 * `entry_patch` record, as an elide pass appends) reaches every live guest.
 * The TUI guest's replica entry and model context, and the web guest's
 * transcript row, read the new value, the same value as an entry written with
 * it inline, and no guest shows the record as an entry.
 *
 * And: the host's session holds entries it never sends (the
 * `tool_execution_start` record before each tool result, `entry_patch`
 * records in a welcome snapshot, other `custom` entries). The TUI guest walks
 * its replica's parent links to build its model context, after a record, at
 * the welcome and after a compaction, and that context holds what the host's
 * holds. A host of the older release (Cut17) links each entry it sends to the
 * parent its session gives it, one guests may never get; the TUI guest's
 * context holds what the host's holds from such a host too.
 *
 * A real host `SessionManager` broadcasts through `CollabHost`; the real TUI
 * `CollabGuestLink` and the real web `GuestClient` apply the frames. The
 * in-memory relay (./helpers/in-memory-relay) runs the real sockets.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as os from "node:os";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { generateRoomKey, importRoomKey, open } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import {
	COLLAB_PROMPT_MESSAGE_TYPE,
	COLLAB_PROTO,
	type CollabFrame,
	formatCollabLink,
	parseCollabLink,
	unpackEnvelope,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { MAX_REPLICATED_PAYLOAD_BYTES } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { refreshDirsFromEnv, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { isEntryPatchRecord } from "@oh-my-pi/pi-utils/entry-patches";
import type { SessionEntry as WireSessionEntry } from "@oh-my-pi/pi-wire";
import { GuestClient } from "../../../collab-web/src/lib/client";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { FakeWebSocket, installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const HEAVY = "heavy tool output";
const ELIDED = "[elided]";

/** Minimal host `InteractiveModeContext`: only the members `CollabHost` reads. */
function makeHostContext(manager: SessionManager): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: manager,
		session: {
			isStreaming: false,
			isAborting: false,
			queuedMessageCount: 0,
			sessionName: "host session",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: () => {},
			promptCustomMessage: () => Promise.resolve(),
			abort: () => Promise.resolve(),
		},
		eventBus: undefined,
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			getCachedContextBreakdown: () => ({ usedTokens: 0, contextWindow: 0 }),
		},
		ui: { requestRender: () => {} },
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

interface GuestHarness {
	guest: CollabGuestLink;
	session: AgentSession;
	ctx: InteractiveModeContext;
	dispose: () => Promise<void>;
}

/** Real TUI guest: a live `AgentSession` + `SessionManager` behind a `CollabGuestLink`; UI touchpoints are no-ops. */
function makeGuestHarness(): GuestHarness {
	const tempDir = TempDir.createSync("@pi-collab-entry-patch-");
	const manager = SessionManager.create(tempDir.path(), tempDir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const ctx = {
		settings: Settings.isolated(),
		sessionManager: manager,
		session,
		statusContainer: { clear: () => {}, disposeChildren: () => {} },
		pendingShellContainer: { clear: () => {} },
		pendingMessagesContainer: { clear: () => {} },
		compactionQueuedMessages: [],
		streamingComponent: undefined,
		streamingMessage: undefined,
		pendingTools: new Map(),
		loadingAnimation: undefined,
		autoCompactionLoader: undefined,
		retryLoader: undefined,
		ensureLoadingAnimation: () => {},
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			markActivityStart: () => {},
			markActivityEnd: () => {},
			getCachedContextBreakdown: () => ({ usedTokens: 0, contextWindow: 0 }),
			resetActiveTime: () => {},
		},
		ui: { requestRender: () => {} },
		chatContainer: { clear: () => {}, disposeChildren: () => {} },
		resetObserverRegistry: () => {},
		syncRunningSubagentBadge: () => {},
		setCollabGuest: (guest: InteractiveModeContext["collabGuest"]) => {
			Object.assign(ctx, { collabGuest: guest });
		},
		renderInitialMessages: () => Promise.resolve(),
		reloadTodos: () => Promise.resolve(),
		showStatus: () => {},
		showError: () => {},
		eventController: {
			dispatchSessionEvent: () => Promise.resolve(),
			takeDisplaceableComponents: () => [],
			resetTranscriptAnchors: () => {},
		},
		eventBus: undefined,
		collabGuest: undefined,
		handleResumeSession: () => Promise.resolve(),
	} as unknown as InteractiveModeContext;
	const guest = new CollabGuestLink(ctx);
	return {
		guest,
		session,
		ctx,
		dispose: async () => {
			await guest.leave("test cleanup").catch(() => {});
			await session.dispose().catch(() => {});
			await tempDir.remove().catch(() => {});
		},
	};
}

/** Frames cross real WebCrypto seal/open, which settles on the event loop: poll until `predicate` holds. */
async function settleFrames(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(1);
	}
	if (!predicate()) throw new Error("condition not met while settling collab frames");
}

/** `content` of a message entry, as the TUI replica or the web transcript holds it. */
function messageContent(entry: SessionEntry | WireSessionEntry | undefined): unknown {
	return entry?.type === "message" && "content" in entry.message ? entry.message.content : undefined;
}

/** A host holding one user message, `targetId`, that its guests receive in the welcome snapshot. */
async function startHost(): Promise<{ hostManager: SessionManager; host: CollabHost; targetId: string }> {
	const hostManager = SessionManager.inMemory();
	const targetId = hostManager.appendMessage({ role: "user", content: HEAVY, timestamp: 1 });
	const host = new CollabHost(makeHostContext(hostManager));
	cleanups.push(() => host.stop("test done"));
	await host.start("ws://localhost:8788");
	return { hostManager, host, targetId };
}

/**
 * On the live host: a control entry written with the field inline, the record
 * that sets the field on `targetId`, then one more entry. Frames apply in
 * order, so a guest holding the last entry has applied the record.
 */
async function patchLive(
	hostManager: SessionManager,
	targetId: string,
): Promise<{ controlId: string; lastId: string }> {
	const controlId = hostManager.appendMessage({ role: "user", content: ELIDED, timestamp: 2 });
	await hostManager.patchEntries([{ entryId: targetId, message: { content: ELIDED } }]);
	const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 3 });
	return { controlId, lastId };
}

/**
 * One tool turn as `AgentSession` writes it: the user's request, the call, the
 * `tool_execution_start` record (which guests never get), the result, the
 * reply. Returns the tool result's id.
 */
function appendToolTurn(manager: SessionManager, toolText: string): string {
	manager.appendMessage({ role: "user", content: "read a.txt", timestamp: 1 });
	const call: AssistantMessage = {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } }],
		stopReason: "toolUse",
	};
	manager.appendMessage(call);
	manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: "call-1",
		toolName: "read",
		startedAt: new Date(0).toISOString(),
	});
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: toolText }],
		isError: false,
		timestamp: 3,
	};
	const toolId = manager.appendMessage(result);
	manager.appendMessage(createAssistantMessage("done"));
	return toolId;
}

/** What a model context holds of one message: its role and its text. */
interface ContextMessageView {
	role: string;
	content?: unknown;
	summary?: unknown;
}

/** What a model context holds of each message. */
function contextView(messages: readonly AgentMessage[]): ContextMessageView[] {
	return messages.map(message => ({
		role: message.role,
		...("content" in message && { content: message.content }),
		...("summary" in message && { summary: message.summary }),
	}));
}

/** Start a host on `hostManager` and join one TUI guest to it. */
async function joinTuiGuest(hostManager: SessionManager): Promise<GuestHarness> {
	const host = new CollabHost(makeHostContext(hostManager));
	cleanups.push(() => host.stop("test done"));
	await host.start("ws://localhost:8788");
	const harness = makeGuestHarness();
	cleanups.push(harness.dispose);
	await harness.guest.join(host.link);
	return harness;
}

/** The entry types a host of the older release (Cut17) sends: no `/clear` boundary, notebook or record. */
const OLDER_HOST_ENTRY_TYPES: Record<string, true> = {
	message: true,
	custom_message: true,
	compaction: true,
	branch_summary: true,
	model_change: true,
	thinking_level_change: true,
};

/**
 * Host `hostManager` as the older release (Cut17) does and join one TUI guest
 * to it. That host sends its entries of {@link OLDER_HOST_ENTRY_TYPES}, in its
 * welcome snapshot and live, each as its session holds it: an entry whose
 * parent is one the host never sends (the `tool_execution_start` record before
 * a tool result) names that parent.
 */
async function joinOlderHost(hostManager: SessionManager): Promise<GuestHarness> {
	const roomId = "older-host-room";
	const roomKey = generateRoomKey();
	const socket = new CollabSocket({
		wsUrl: `ws://localhost:8788/r/${roomId}`,
		role: "host",
		key: await importRoomKey(roomKey),
	});
	const opened = Promise.withResolvers<void>();
	socket.onOpen = () => opened.resolve();
	socket.onFrame = (frame, fromPeer) => {
		if (frame.t !== "hello") return;
		const snapshot = hostManager.snapshotForReplication();
		const entries = snapshot.entries.filter(entry => entry.type in OLDER_HOST_ENTRY_TYPES);
		const state: Extract<CollabFrame, { t: "welcome" }>["state"] = {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "older host session",
			cwd: "/tmp",
			participants: [{ name: "Host", role: "host" }],
		};
		const welcome: CollabFrame = {
			t: "welcome",
			proto: COLLAB_PROTO,
			header: snapshot.header,
			state,
			agents: [],
			entryCount: entries.length,
		};
		socket.send(welcome, fromPeer);
		if (entries.length > 0) socket.send({ t: "snapshot-chunk", entries, final: true }, fromPeer);
	};
	hostManager.onEntryAppended = entry => {
		if (entry.type in OLDER_HOST_ENTRY_TYPES) socket.send({ t: "entry", entry });
	};
	cleanups.push(async () => {
		hostManager.onEntryAppended = undefined;
		socket.close();
	});
	socket.connect();
	await opened.promise;
	const harness = makeGuestHarness();
	cleanups.push(harness.dispose);
	await harness.guest.join(formatCollabLink("ws://localhost:8788", roomId, roomKey));
	return harness;
}

/**
 * The probe that found the older host's links dropping a guest's history: a
 * tool turn, a guest's prompt (as `CollabHost` has the host's session write
 * it), then a user message. Returns the user message's id.
 */
function toolTurnThenGuestPrompt(manager: SessionManager): string {
	appendToolTurn(manager, HEAVY);
	manager.appendCustomMessageEntry(COLLAB_PROMPT_MESSAGE_TYPE, "a guest's prompt", true, { from: "guest" }, "user");
	return manager.appendMessage({ role: "user", content: "after the guest's prompt", timestamp: 9 });
}

/** The roles of the context {@link toolTurnThenGuestPrompt} leaves after a seed message. */
const PROBE_ROLES: AgentMessage["role"][] = ["user", "user", "assistant", "toolResult", "assistant", "custom", "user"];

/** Run every step in order, each even when one before it throws; then throw the failures together. */
async function runEach(steps: readonly (() => unknown)[]): Promise<void> {
	const failures: unknown[] = [];
	for (const step of steps) {
		try {
			await step();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length > 0) throw new AggregateError(failures, "collab test cleanup failed");
}

/** Run the cleanups of the session so far, so one test can run two sessions in turn. */
async function endSession(): Promise<void> {
	await runEach(cleanups.splice(0).reverse());
}

// The guest writes its replica under getConfigRootDir(); redirect the config
// root to a temp HOME so the test never touches the real ~/.omp.
let homedirSpy: Mock<typeof os.homedir> | undefined;
let homeDir: TempDir | undefined;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let model: Model;

beforeAll(() => {
	homeDir = TempDir.createSync("@pi-collab-entry-patch-home-");
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("expected bundled anthropic model");
	model = bundled;
});

afterAll(async () => {
	await runEach([
		() => uninstallInMemoryRelay(),
		() => authStorage?.close(),
		() => homedirSpy?.mockRestore(),
		() => refreshDirsFromEnv(),
		() => homeDir?.remove(),
	]);
}, 30_000);

/** Stops a host or an older host's socket and disposes a guest after each test, newest first. */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	await runEach(cleanups.splice(0).reverse());
}, 30_000);

describe("collab host entry_patch → live guests", () => {
	it("sets the field on the TUI guest's replica entry and model context, and shows no record", async () => {
		const { hostManager, host, targetId } = await startHost();
		const harness = makeGuestHarness();
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		await settleFrames(() => harness.session.messages.length === 1);

		const { controlId, lastId } = await patchLive(hostManager, targetId);
		const replica = harness.session.sessionManager;
		await settleFrames(() => replica.getEntry(lastId) !== undefined);

		expect(messageContent(replica.getEntry(targetId))).toBe(ELIDED);
		expect(messageContent(replica.getEntry(targetId))).toBe(messageContent(replica.getEntry(controlId)));
		// The model context: the patched message, the control, the last entry; nothing from the record.
		expect(harness.session.messages.map(message => ("content" in message ? message.content : message.role))).toEqual([
			ELIDED,
			ELIDED,
			"after",
		]);
	}, 30_000);

	it("sets the field on the web guest's transcript row, and lists no record", async () => {
		const { hostManager, host, targetId } = await startHost();
		const web = new GuestClient(host.link, "web guest");
		cleanups.push(async () => web.close());
		web.connect();
		await settleFrames(() => web.getSnapshot().phase === "live" && web.getSnapshot().entries.length === 1);

		const { controlId, lastId } = await patchLive(hostManager, targetId);
		await settleFrames(() => web.getSnapshot().entries.some(entry => entry.id === lastId));

		const entries = web.getSnapshot().entries;
		expect(entries.map(entry => entry.id)).toEqual([targetId, controlId, lastId]);
		expect(entries.map(messageContent)).toEqual([ELIDED, ELIDED, "after"]);
	}, 30_000);

	it("sends no record past the frame ceiling, only a notice, never a truncated value", async () => {
		const { hostManager, host, targetId } = await startHost();
		const harness = makeGuestHarness();
		cleanups.push(harness.dispose);
		await harness.guest.join(host.link);
		const web = new GuestClient(host.link, "web guest");
		cleanups.push(async () => web.close());
		web.connect();
		await settleFrames(() => web.getSnapshot().phase === "live" && web.getSnapshot().entries.length === 1);

		const oversized = "x".repeat(MAX_REPLICATED_PAYLOAD_BYTES + 1);
		await hostManager.patchEntries([{ entryId: targetId, message: { content: oversized } }]);
		const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 3 });
		const replica = harness.session.sessionManager;
		await settleFrames(
			() => web.getSnapshot().entries.some(entry => entry.id === lastId) && replica.getEntry(lastId) !== undefined,
		);

		const snapshot = web.getSnapshot();
		expect(snapshot.entries.map(entry => entry.id)).toEqual([targetId, lastId]);
		// The guests keep the value they had; a resync brings the host's.
		expect(messageContent(snapshot.entries[0])).toBe(HEAVY);
		expect(snapshot.notices.map(notice => notice.message)).toContain(
			"Host entry omitted: too large to replicate (entry_patch).",
		);
		expect(replica.getEntries().filter(isEntryPatchRecord)).toEqual([]);
		expect(contextView(harness.session.messages)).toEqual([
			{ role: "user", content: HEAVY },
			{ role: "user", content: "after" },
		]);
	}, 30_000);
});

describe("collab host → TUI guest model context, past entries guests never get", () => {
	/** A live tool turn, its result's field set inline or by a record, then one more message. */
	async function liveToolTurn(
		mode: "inline" | "record",
	): Promise<{ guest: ContextMessageView[]; host: ContextMessageView[] }> {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const harness = await joinTuiGuest(hostManager);
		const toolId = appendToolTurn(hostManager, mode === "inline" ? ELIDED : HEAVY);
		if (mode === "record") {
			await hostManager.patchEntries([{ entryId: toolId, message: { content: [{ type: "text", text: ELIDED }] } }]);
		}
		const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);
		const seen = {
			guest: contextView(harness.session.messages),
			host: contextView(hostManager.buildSessionContext().messages),
		};
		await endSession();
		return seen;
	}

	it("keeps the history above a tool result when a record on it arrives, as the inline control does", async () => {
		const control = await liveToolTurn("inline");
		const patched = await liveToolTurn("record");
		expect(control.guest.map(message => message.role)).toEqual([
			"user",
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"user",
		]);
		expect(patched.guest).toEqual(control.guest);
		expect(patched.guest).toEqual(patched.host);
	}, 30_000);

	it("gives a joining guest the whole context of a session with a tool call and a record", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const toolId = appendToolTurn(hostManager, HEAVY);
		await hostManager.patchEntries([{ entryId: toolId, message: { content: [{ type: "text", text: ELIDED }] } }]);
		// The welcome snapshot carries no record, and this entry's parent is one.
		hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });

		const harness = await joinTuiGuest(hostManager);

		const guest = contextView(harness.session.messages);
		expect(guest).toHaveLength(6);
		expect(guest).toContainEqual({ role: "toolResult", content: [{ type: "text", text: ELIDED }] });
		expect(guest).toEqual(contextView(hostManager.buildSessionContext().messages));
	}, 30_000);

	it("rebuilds the context from a record, so a custom message's patched content shows", async () => {
		// A custom message's model message is built from its entry, so setting the
		// entry's field changes the context only through a rebuild.
		const run = async (mode: "inline" | "record"): Promise<ContextMessageView[]> => {
			const hostManager = SessionManager.inMemory();
			hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
			const noteId = hostManager.appendCustomMessageEntry("probe-note", mode === "inline" ? ELIDED : HEAVY, true);
			hostManager.appendMessage(createAssistantMessage("done"));
			const harness = await joinTuiGuest(hostManager);
			if (mode === "record") await hostManager.patchEntries([{ entryId: noteId, entry: { content: ELIDED } }]);
			const lastId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 9 });
			await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);
			const guest = contextView(harness.session.messages);
			await endSession();
			return guest;
		};
		const control = await run("inline");
		expect(control).toContainEqual({ role: "custom", content: ELIDED });
		expect(await run("record")).toEqual(control);
	}, 30_000);

	it("rebuilds the whole context from a record written after an entry guests never get", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const harness = await joinTuiGuest(hostManager);
		const toolId = appendToolTurn(hostManager, HEAVY);
		hostManager.appendCustomEntry("probe-state", { step: 1 });
		await hostManager.patchEntries([{ entryId: toolId, message: { content: [{ type: "text", text: ELIDED }] } }]);
		const recordId = hostManager.getLeafId();
		if (!recordId) throw new Error("expected the record as the host's leaf");
		await settleFrames(() => harness.session.sessionManager.getEntry(recordId) !== undefined);

		const guest = contextView(harness.session.messages);
		expect(guest).toHaveLength(5);
		expect(guest).toEqual(contextView(hostManager.buildSessionContext().messages));
	}, 30_000);

	it("keeps a compaction's kept history when its cut starts at an entry guests never get", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "first", timestamp: 0 });
		hostManager.appendMessage(createAssistantMessage("reply"));
		const harness = await joinTuiGuest(hostManager);
		// A cut takes in the non-message entries just before its first kept message.
		const keptId = hostManager.appendCustomEntry("probe-state", { step: 1 });
		hostManager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
		appendToolTurn(hostManager, HEAVY);
		hostManager.appendCompaction("SUMMARY", undefined, keptId, 100);
		await settleFrames(() => harness.session.messages[0]?.role === "compactionSummary");

		const guest = contextView(harness.session.messages);
		expect(guest.map(message => message.role)).toEqual([
			"compactionSummary",
			"user",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(guest).toEqual(contextView(hostManager.buildSessionContext().messages));
	}, 30_000);

	it("keeps the turns after a native compaction's replay point when that point is an entry guests never get", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "first", timestamp: 0 });
		const harness = await joinTuiGuest(hostManager);
		const throughId = hostManager.appendCustomEntry("probe-state", { step: 1 });
		hostManager.appendMessage(createAssistantMessage("after the replay point"));
		hostManager.appendCompaction("SUMMARY", undefined, "", 100, {
			providerReplayThroughEntryId: throughId,
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "SUMMARY", signature: "sig" } },
		});
		await settleFrames(() => harness.session.messages[0]?.role === "compactionSummary");

		const guest = contextView(harness.session.messages);
		expect(guest.map(message => message.role)).toEqual(["compactionSummary", "assistant"]);
		expect(guest).toEqual(contextView(hostManager.buildSessionContext().messages));
	}, 30_000);
});

describe("collab host → TUI guest model context, the host's after each live entry", () => {
	/**
	 * Once the guest holds `lastId`: its agent messages (`/dump`, context
	 * estimates) and a context rebuild from its replica both equal the host's
	 * model context.
	 */
	async function expectHostContext(harness: GuestHarness, hostManager: SessionManager, lastId: string): Promise<void> {
		await settleFrames(() => harness.session.sessionManager.getEntry(lastId) !== undefined);
		const host = contextView(hostManager.buildSessionContext().messages);
		expect(contextView(harness.session.messages)).toEqual(host);
		expect(contextView(harness.session.buildDisplaySessionContext().messages)).toEqual(host);
	}

	const NOTES = { version: 1, text: "Keep the rollback plan." };

	it("adds a live custom message to the context", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const harness = await joinTuiGuest(hostManager);
		const noteId = hostManager.appendCustomMessageEntry("probe-note", "a note for the model", true);
		await expectHostContext(harness, hostManager, noteId);
		expect(contextView(harness.session.messages)).toContainEqual({ role: "custom", content: "a note for the model" });
	}, 30_000);

	it("drops the history before a live /clear boundary", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "before the clear", timestamp: 0 });
		hostManager.appendMessage(createAssistantMessage("reply"));
		const harness = await joinTuiGuest(hostManager);
		hostManager.appendResetBoundary();
		const lastId = hostManager.appendMessage({ role: "user", content: "after the clear", timestamp: 1 });
		await expectHostContext(harness, hostManager, lastId);
		expect(contextView(harness.session.messages)).toEqual([{ role: "user", content: "after the clear" }]);
	}, 30_000);

	it("adds the context notebook a live entry writes", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const harness = await joinTuiGuest(hostManager);
		hostManager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, NOTES);
		const lastId = hostManager.appendMessage({ role: "user", content: "after the notes", timestamp: 1 });
		await expectHostContext(harness, hostManager, lastId);
		expect(harness.session.messages.map(message => message.role)).toEqual(["custom", "user", "user"]);
	}, 30_000);

	it("gives a joining guest the context of a session with a /clear boundary and a notebook", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "before the clear", timestamp: 0 });
		hostManager.appendMessage(createAssistantMessage("reply"));
		hostManager.appendResetBoundary();
		hostManager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, NOTES);
		const lastId = hostManager.appendMessage({ role: "user", content: "after the clear", timestamp: 1 });
		const harness = await joinTuiGuest(hostManager);
		await expectHostContext(harness, hostManager, lastId);
		expect(harness.session.messages.map(message => message.role)).toEqual(["custom", "user"]);
	}, 30_000);

	it("keeps the whole context after a tool turn and a guest's prompt from an older host, whose links name entries it never sends", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const harness = await joinOlderHost(hostManager);
		const lastId = toolTurnThenGuestPrompt(hostManager);
		await expectHostContext(harness, hostManager, lastId);
		expect(harness.session.messages.map(message => message.role)).toEqual(PROBE_ROLES);
	}, 30_000);

	it("keeps the whole context after a tool turn and a guest's prompt from a host that links each entry to one it sends", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const harness = await joinTuiGuest(hostManager);
		const lastId = toolTurnThenGuestPrompt(hostManager);
		await expectHostContext(harness, hostManager, lastId);
		expect(harness.session.messages.map(message => message.role)).toEqual(PROBE_ROLES);
	}, 30_000);

	it("gives a joining guest the whole context of a session with a tool turn and a guest's prompt from an older host", async () => {
		const hostManager = SessionManager.inMemory();
		hostManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
		const lastId = toolTurnThenGuestPrompt(hostManager);
		const harness = await joinOlderHost(hostManager);
		await expectHostContext(harness, hostManager, lastId);
		expect(harness.session.messages.map(message => message.role)).toEqual(PROBE_ROLES);
	}, 30_000);
});

it("a superseded terminal snapshot cannot admit entries ahead of the next welcome", async () => {
	const { host, targetId } = await startHost();
	const { guest, session, ctx, dispose } = makeGuestHarness();
	cleanups.push(dispose);
	const originalConnect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const connect = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		originalConnect.call(this);
	});
	try {
		await guest.join(host.link);
	} finally {
		connect.mockRestore();
	}
	if (!transport || !guest.state) throw new Error("Fixture did not join the terminal guest");
	expect(session.sessionManager.getEntry(targetId)).toBeDefined();
	const state = guest.state;
	const renderStarted = Promise.withResolvers<void>();
	const finishRender = Promise.withResolvers<void>();
	const nextRender = Promise.withResolvers<void>();
	let renderCount = 0;
	const draw = spyOn(ctx, "renderInitialMessages").mockImplementation(async () => {
		if (++renderCount === 1) {
			renderStarted.resolve();
			await finishRender.promise;
		} else {
			nextRender.resolve();
		}
	});
	const send = spyOn(transport, "send").mockImplementation(() => {});
	const manager = session.sessionManager;
	const originalReplay = manager.replayReplicatedEntry.bind(manager);
	const live = Promise.withResolvers<void>();
	const replayed: string[] = [];
	const replay = spyOn(manager, "replayReplicatedEntry").mockImplementation(entry => {
		replayed.push(entry.id);
		const edited = originalReplay(entry);
		if (entry.id === "decaf012") live.resolve();
		return edited;
	});
	const replicaHeader = manager.getHeader();
	if (!replicaHeader) throw new Error("Expected the current replica header");
	const header = { ...replicaHeader, id: "host-view", timestamp: new Date(1).toISOString(), cwd: state.cwd };
	try {
		transport.onOpen?.();
		transport.onFrame?.({ t: "welcome", proto: COLLAB_PROTO, header, state, agents: [], entryCount: 0 }, 0);
		await withTimeout(renderStarted.promise, 5_000, "the old snapshot did not start rendering");
		transport.onClose?.("reconnecting", true);
		transport.onOpen?.();
		transport.onFrame?.(
			{
				t: "entry",
				entry: {
					type: "message",
					id: "ca11abcd",
					parentId: null,
					timestamp: header.timestamp,
					message: { role: "user", content: "included in the joining cut", timestamp: 1 },
				},
			},
			0,
		);
		transport.onFrame?.({ t: "welcome", proto: COLLAB_PROTO, header, state, agents: [], entryCount: 1 }, 0);
		transport.onFrame?.(
			{
				t: "snapshot-chunk",
				final: true,
				entries: [
					{
						type: "message",
						id: "ca11abcd",
						parentId: null,
						timestamp: header.timestamp,
						message: { role: "user", content: "included in the joining cut", timestamp: 1 },
					},
				],
			},
			0,
		);
		finishRender.resolve();
		await withTimeout(nextRender.promise, 5_000, "the new snapshot did not start rendering");
		transport.onFrame?.(
			{
				t: "entry",
				entry: {
					type: "message",
					id: "decaf012",
					parentId: "ca11abcd",
					timestamp: header.timestamp,
					message: { role: "user", content: "post-cut append", timestamp: 2 },
				},
			},
			0,
		);
		await withTimeout(live.promise, 5_000, "the post-cut append did not reach the replica");
		expect(replayed).toEqual(["decaf012"]);
		expect(manager.getBranch().map(entry => [entry.id, entry.parentId])).toEqual([
			["ca11abcd", null],
			["decaf012", "ca11abcd"],
		]);

		const showError = spyOn(ctx, "showError");
		vi.useFakeTimers();
		try {
			transport.onClose?.("reconnecting again", true);
			transport.onOpen?.();
			vi.advanceTimersByTime(29_999);
			expect(showError).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(showError).toHaveBeenCalledWith("timed out waiting for the host's welcome");
		} finally {
			vi.useRealTimers();
			showError.mockRestore();
		}
	} finally {
		finishRender.resolve();
		draw.mockRestore();
		send.mockRestore();
		replay.mockRestore();
	}
});

it("a browser and terminal guest join the retained live cut while authoritative repair is paused", async () => {
	using dir = TempDir.createSync("@omp-two-guests-live-cut-");
	const stagedWrite = Promise.withResolvers<void>();
	const refuseWrite = Promise.withResolvers<void>();
	const repairWrite = Promise.withResolvers<void>();
	const finishRepair = Promise.withResolvers<void>();
	const refusal = new Error("refused guest-cut batch fixture");
	let phase: "normal" | "stage" | "repair" = "normal";
	const storage = new (class extends FileSessionStorage {
		override async writeTextAtomic(file: string, body: string, options?: WriteTextAtomicOptions): Promise<void> {
			if (phase === "stage") {
				stagedWrite.resolve();
				await refuseWrite.promise;
				throw refusal;
			}
			if (phase === "repair") {
				repairWrite.resolve();
				await finishRepair.promise;
			}
			await super.writeTextAtomic(file, body, options);
		}
	})();
	const manager = SessionManager.create(dir.path(), dir.path(), storage);
	const append = (content: string) => manager.appendMessage({ role: "user", content, timestamp: 1 });
	const root = append("root");
	await manager.ensureOnDisk();
	const host = new CollabHost(makeHostContext(manager));
	const terminal = makeGuestHarness();
	let terminalJoin: Promise<unknown> | undefined;
	let batch: Promise<unknown> | undefined;
	try {
		await host.start("ws://localhost:8788");
		const existing = new GuestClient(host.link, "existing guest");
		cleanups.push(async () => existing.close());
		const existingReady = Promise.withResolvers<void>();
		const stopExisting = existing.subscribe(() => {
			if (existing.getSnapshot().phase === "live") existingReady.resolve();
		});
		existing.connect();
		try {
			await withTimeout(existingReady.promise, 5_000, "the first browser did not join");
		} finally {
			stopExisting();
		}
		phase = "stage";
		let staged!: string;
		batch = manager
			.appendEntriesAtomically(() => {
				staged = append("cancelled");
			})
			.catch(error => error);
		await withTimeout(stagedWrite.promise, 5_000, "the host batch did not enter storage");
		const retained = append("retained");
		const bothHellos = Promise.withResolvers<void>();
		let attempted = 0;
		const originalSnapshot = manager.snapshotForReplication.bind(manager);
		const snapshotSpy = spyOn(manager, "snapshotForReplication").mockImplementation(() => {
			if (++attempted === 2) bothHellos.resolve();
			return originalSnapshot();
		});
		const browser = new GuestClient(host.link, "joining browser");
		cleanups.push(async () => browser.close());
		const browserReady = Promise.withResolvers<void>();
		const laterReceived = Promise.withResolvers<void>();
		const earlyEntries: string[] = [];
		const stopBrowser = browser.subscribe(() => {
			const snapshot = browser.getSnapshot();
			if (snapshot.phase !== "live") earlyEntries.push(...snapshot.entries.map(entry => entry.id));
			else if (snapshot.entries.length === 2) browserReady.resolve();
			else if (snapshot.entries.length === 3) laterReceived.resolve();
		});
		try {
			browser.connect();
			terminalJoin = terminal.guest.join(host.link).catch(error => error);
			await withTimeout(bothHellos.promise, 5_000, "both pending guests did not read their cuts");
			expect(host.participants).toHaveLength(2);
			phase = "repair";
			refuseWrite.resolve();
			await withTimeout(repairWrite.promise, 5_000, "authoritative repair did not start");
			expect(await withTimeout(terminalJoin, 5_000, "terminal welcome stalled")).toBeUndefined();
			await withTimeout(browserReady.promise, 5_000, "browser welcome stalled");
			const replica = terminal.session.sessionManager;
			expect(replica.getEntry(staged)).toBeUndefined();
			expect(
				replica
					.getEntries()
					.filter(entry => entry.type === "message")
					.map(entry => [entry.id, entry.parentId]),
			).toEqual([
				[root, null],
				[retained, root],
			]);
			expect(browser.getSnapshot().entries.map(entry => entry.id)).toEqual([root, retained]);
			expect(earlyEntries).toEqual([]);
			const terminalLater = Promise.withResolvers<void>();
			const replay = replica.replayGuestEntry.bind(replica);
			const spy = spyOn(replica, "replayGuestEntry").mockImplementation(frame => {
				const changed = replay(frame);
				terminalLater.resolve();
				return changed;
			});
			try {
				const later = append("after cut");
				await withTimeout(
					Promise.all([laterReceived.promise, terminalLater.promise]),
					5_000,
					"live append did not reach both guests",
				);
				expect(
					replica
						.getBranch()
						.filter(entry => entry.type === "message")
						.map(entry => entry.id),
				).toEqual([root, retained, later]);
				expect(replica.getEntry(later)?.parentId).toBe(retained);
				expect(browser.getSnapshot().entries.map(entry => entry.id)).toEqual([root, retained, later]);
			} finally {
				spy.mockRestore();
			}
		} finally {
			stopBrowser();
			snapshotSpy.mockRestore();
		}
		finishRepair.resolve();
		expect(await batch).toBe(refusal);
	} finally {
		refuseWrite.resolve();
		finishRepair.resolve();
		await batch;
		await host.stop("test complete");
		await terminalJoin;
		await terminal.dispose();
		await manager.close();
	}
});

it("keeps the terminal replica unchanged when its reconnect socket closes before dispatch", async () => {
	const { host, hostManager, targetId } = await startHost();
	const { guest, session, ctx, dispose } = makeGuestHarness();
	cleanups.push(dispose);
	let transport: CollabSocket | undefined;
	const connectGuest = CollabSocket.prototype.connect;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		connectGuest.call(this);
	});
	let first!: FakeWebSocket;
	let second!: FakeWebSocket;
	const frames: Uint8Array[] = [];
	const originalDeliver = FakeWebSocket.prototype.deliver;
	const probe = spyOn(FakeWebSocket.prototype, "deliver").mockImplementation(function (this: FakeWebSocket, bytes) {
		if (this.role === "guest") {
			if (!first) first = this;
			if (this !== first) {
				second = this;
				frames.push(new Uint8Array(bytes));
				return;
			}
		}
		originalDeliver.call(this, bytes);
	});
	const report = spyOn(ctx, "showStatus");
	try {
		await guest.join(host.link);
		capture.mockRestore();
		if (!transport || !transport.onFrame || !transport.onGuestEntry)
			throw new Error("Expected the live guest transport");
		const receiveFrame = transport.onFrame;
		const receiveEntry = transport.onGuestEntry;
		const appliedFromTransport: string[] = [];
		transport.onFrame = (frame, peer) => {
			appliedFromTransport.push(frame.t);
			receiveFrame(frame, peer);
		};
		transport.onGuestEntry = (frame, peer) => {
			appliedFromTransport.push(frame.t);
			receiveEntry(frame, peer);
		};
		const manager = session.sessionManager;
		expect(manager.getEntry(targetId)).toBeDefined();
		const queuedId = "deca0005";
		receiveFrame(
			{
				t: "entry",
				entry: {
					type: "message",
					id: queuedId,
					parentId: targetId,
					timestamp: new Date(1).toISOString(),
					message: { role: "user", content: "queued on the closing socket", timestamp: 1 },
				},
			},
			0,
		);
		first.readyState = FakeWebSocket.CLOSING;
		await Bun.sleep(0);
		expect(manager.getEntry(queuedId)).toBeUndefined();
		const link = parseCollabLink(host.link);
		if ("error" in link) throw new Error(link.error);
		const key = await importRoomKey(link.key);
		first.close();
		await settleFrames(() => host.participants.length === 1, 1_000);
		const duringGap = hostManager.appendMessage({
			role: "user",
			content: "requested reconnect snapshot row",
			timestamp: 2,
		});
		await settleFrames(() => frames.length >= 2, 4_000);
		expect(second).not.toBe(first);
		expect(second.readyState).toBe(FakeWebSocket.OPEN);
		const afterCut = hostManager.appendMessage({
			role: "user",
			content: "live row after the reconnect cut",
			timestamp: 3,
		});
		const received: CollabFrame[] = [];
		for (let next = 0; ;) {
			await settleFrames(() => frames.length > next, 1_000);
			const envelope = unpackEnvelope(frames[next++]!);
			if (!envelope) throw new Error("expected host envelope");
			const frame = await open(key, envelope.payload);
			received.push(frame);
			if (frame.t === "entry" && frame.entry.id === afterCut) break;
		}
		expect(received[0]?.t).toBe("welcome");
		const contents = received.flatMap(frame =>
			frame.t === "snapshot-chunk" ? frame.entries.map(entry => entry.id) : [],
		);
		expect(contents).toContain(duringGap);
		expect(contents).not.toContain(afterCut);
		for (const data of frames) second.onmessage?.({ data });
		second.close();
		await settleFrames(
			() => report.mock.calls.filter(([status]) => status.includes("reconnecting")).length === 2,
			500,
		);
		await Bun.sleep(300);
		expect(appliedFromTransport).not.toContain("welcome");
		expect(appliedFromTransport).not.toContain("snapshot-chunk");
		expect(appliedFromTransport).not.toContain("entry");
		expect(second.readyState).toBe(FakeWebSocket.CLOSED);
		expect(manager.getEntry(targetId)).toBeDefined();
		expect(manager.getEntry(duringGap)).toBeUndefined();
		expect(manager.getEntry(afterCut)).toBeUndefined();
		expect(report.mock.calls.some(([status]) => status.startsWith("Reconnected"))).toBe(false);
		probe.mockRestore();
		await settleFrames(() => manager.getEntry(afterCut) !== undefined, 4_000);
		expect(manager.getEntry(duringGap)).toBeDefined();
	} finally {
		capture.mockRestore();
		probe.mockRestore();
		report.mockRestore();
	}
}, 10_000);
