/**
 * A host that cannot build a joining guest's welcome logs it as an error and ends that guest's join with the reason,
 * as a refused hello does; before, the throw was logged at debug level only and the guest waited for a welcome.
 */
import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger } from "@oh-my-pi/pi-utils";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const session = SessionManager.inMemory();
session.appendMessage({ role: "user", content: "first", timestamp: Date.now() });

/** A host context whose session cannot be read for a snapshot. */
function hostContext(): InteractiveModeContext {
	return {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionId: () => session.getSessionId(),
			getCwd: () => "/tmp",
			getSessionFile: () => undefined,
			snapshotForReplication: () => {
				throw new Error("snapshot unreadable");
			},
			getEntry: (id: string) => session.getEntry(id),
			onEntryAppended: undefined,
		},
		session: {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "welcome-failure",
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
	vi.restoreAllMocks();
});

it("ends a guest's join with the reason when the host cannot build its welcome", async () => {
	const errors = vi.spyOn(logger, "error");
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key: await importRoomKey(parsed.key) });
	const frames: CollabFrame[] = [];
	const ended = Promise.withResolvers<void>();
	socket.onFrame = frame => {
		frames.push(frame);
		if (frame.t === "error") ended.resolve();
	};
	socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "guest", writeToken });
	socket.connect();
	await ended.promise;
	socket.close();
	expect(frames.map(frame => frame.t)).toEqual(["error"]);
	const [end] = frames;
	expect(end?.t === "error" ? end.message : undefined).toContain("snapshot unreadable");
	expect(errors.mock.calls.map(([message]) => message)).toContain("Collab host could not build a guest's welcome");
});
