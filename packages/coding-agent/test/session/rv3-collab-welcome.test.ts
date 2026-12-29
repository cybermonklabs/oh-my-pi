/**
 * A collab guest gets no copy of an entry the host does not replicate, on both of the
 * host's send paths: the live entry (`serializeReplicatedEntry`) and the welcome snapshot a joining guest gets
 * (`CollabHost#serializeSnapshotEntries`, which sends `JSON.stringify(entry)` for an entry under the payload cap).
 * The host here holds a real session whose compaction carries a resume record with a copy of a `custom` entry and
 * `session_init` in a reducer's state, neither of which the host sends a guest.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { type ReplicatedEntry, serializeReplicatedEntry } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import type { CompactionEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";

const SECRET = "extension-state-the-host-keeps-from-guests";
const PROMPT = "the-host-system-prompt-text";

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
	installInMemoryRelay();
	host = new CollabHost(hostContext());
	await host.start("ws://localhost:8788");
});
afterAll(async () => {
	uninstallInMemoryRelay();
	await host.stop("test done");
});

describe("item 14: what a collab guest is sent of a compaction with a resume record", () => {
	it("the session's compaction holds a record that copies the custom entry and holds session_init in a state", () => {
		const record = (session.getEntry(compactionId) as CompactionEntry).resume!;
		// The extension's entry is copied as it is; session_init is in the session facts reducer's state, compressed.
		expect(JSON.stringify(record.carried)).toContain(SECRET);
		expect(JSON.stringify(decodeReducerState(record.reducers, sessionFactsReducer.id))).toContain(PROMPT);
	});

	it("the live path sends the compaction without its record", () => {
		const sent = serializeReplicatedEntry(session.getEntry(compactionId) as ReplicatedEntry).json;
		// No record at all: its states are compressed, so a search of the text alone would not find them.
		expect(JSON.parse(sent)).not.toHaveProperty("resume");
		expect(sent).not.toContain(SECRET);
		expect(sent).not.toContain(PROMPT);
	});

	it("the welcome snapshot sends the compaction without its record", async () => {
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
		const compaction = entries.find(entry => entry.type === "compaction");
		expect(compaction?.id).toBe(compactionId);
		expect(compaction).not.toHaveProperty("resume");
		// What the guest holds: the custom entry and session_init are not among the entries sent.
		expect(entries.some(entry => entry.type === "custom" && entry.customType === "review3.extension-state")).toBe(
			false,
		);
		expect(entries.some(entry => entry.type === "session_init")).toBe(false);
		const welcomeJson = JSON.stringify(entries);
		expect(welcomeJson).not.toContain(SECRET);
		expect(welcomeJson).not.toContain(PROMPT);
	});
});
