/**
 * The welcome snapshot a joining collab guest gets holds no entry the host does not replicate: here a `custom` entry
 * and `session_init`, both before a compaction of the host's real session. The process-wide agent registry holds an
 * agent of another session, as an earlier test file can leave one, and the welcome leaves it out.
 */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";

const SECRET = "extension-state-the-host-keeps-from-guests";
const PROMPT = "the-host-system-prompt-text";
const OTHER_AGENT = "rv3-other-session-agent";

const session = SessionManager.inMemory();
session.appendModelChange("anthropic/claude-sonnet-4-5");
session.appendCustomEntry("review3.extension-state", { secret: SECRET });
session.appendSessionInit({ systemPrompt: [PROMPT], task: "task", tools: ["read"] });
session.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
const kept = session.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
const compactionId = session.appendCompaction("summary", undefined, kept, 100);

function hostContext(): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionId: () => session.getSessionId(),
			getCwd: () => "/tmp",
			getSessionFile: () => undefined,
			snapshotForReplication: () => session.snapshotForReplication(),
			getEntry: (id: string) => session.getEntry(id),
			onEntryAppended: undefined,
		},
		session: {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "review3",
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
			facts: () => ({ context: { tokens: 0, window: 0, percent: null } }),
		},
		ui: { requestRender: () => {} },
		showStatus: () => {},
		collabHost: undefined,
	} as unknown as InteractiveModeContext;
}

let host: CollabHost;
beforeAll(async () => {
	AgentRegistry.global().register({ id: OTHER_AGENT, displayName: OTHER_AGENT, kind: "sub", session: null });
	installInMemoryRelay();
	host = new CollabHost(hostContext());
	await host.start("ws://localhost:8788");
});
afterAll(async () => {
	uninstallInMemoryRelay();
	await host.stop("test done");
	// The registry as this file found it.
	AgentRegistry.global().unregister(OTHER_AGENT);
});

it("sends a joining guest the compaction and none of the entries the host keeps to itself", async () => {
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	const frames: CollabFrame[] = [];
	const done = Promise.withResolvers<void>();
	socket.onFrame = frame => {
		frames.push(frame);
		if (frame.t === "snapshot-chunk" && frame.final) done.resolve();
	};
	socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "review3", writeToken });
	socket.connect();
	await done.promise;
	socket.close();
	const entries: SessionEntry[] = frames.flatMap(frame => (frame.t === "snapshot-chunk" ? frame.entries : []));
	expect(entries.find(entry => entry.type === "compaction")?.id).toBe(compactionId);
	expect(entries.some(entry => entry.type === "custom" && entry.customType === "review3.extension-state")).toBe(false);
	expect(entries.some(entry => entry.type === "session_init")).toBe(false);
	const welcomeJson = JSON.stringify(entries);
	expect(welcomeJson).not.toContain(SECRET);
	expect(welcomeJson).not.toContain(PROMPT);
	const welcome = frames.find(frame => frame.t === "welcome");
	expect(welcome?.t === "welcome" ? welcome.agents.map(agent => agent.id) : undefined).toEqual([]);
});
