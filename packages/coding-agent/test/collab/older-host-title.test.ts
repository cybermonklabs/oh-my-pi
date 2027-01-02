/**
 * A host whose session loader did not check the title's type sends the title an older session file's header holds
 * (a number, an object, null) as the header's title and as the state's session name. A terminal guest joins, names
 * its terminal and keeps its replica with no such title.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { generateRoomKey, importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { COLLAB_PROTO, type CollabFrame, formatCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __saveDirsForTests, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

type WelcomeState = Extract<CollabFrame, { t: "welcome" }>["state"];

const TITLES: readonly { label: string; title: unknown }[] = [
	{ label: "a number", title: 42 },
	{ label: "an object", title: { text: "host title" } },
	{ label: "null", title: null },
	{ label: "a string", title: "host title" },
];

function rejection(err: unknown): string {
	return `rejected: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
}

/** The guest's copy of the host state's session name as it holds it; `none` when it holds none. */
function heldName(guest: CollabGuestLink): unknown {
	const state = guest.state;
	return state && "sessionName" in state ? state.sessionName : "none";
}

/** A terminal guest: a live `AgentSession` and `SessionManager` behind a `CollabGuestLink`; the UI does nothing. */
function makeGuest(model: Model, modelRegistry: ModelRegistry) {
	const tempDir = TempDir.createSync("@pi-collab-older-host-title-");
	const manager = SessionManager.create(tempDir.path(), tempDir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const ctx = {
		settings: Settings.isolated(),
		sessionManager: manager,
		session,
		pendingTools: new Map(),
		compactionQueuedMessages: [],
		clearWorking: () => {},
		ensureWorkingRow: () => {},
		clearTransientSessionUi: () => {},
		updatePendingMessagesDisplay: () => {},
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			markActivityStart: () => {},
			markActivityEnd: () => {},
			facts: () => ({ context: { tokens: 0, window: 0 } }),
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
			reconcileMainRun: () => {},
			reconcileHostViewActivity: () => Promise.resolve(),
			resetMainRun: () => {},
		},
		eventBus: undefined,
		collabGuest: undefined,
		handleResumeSession: () => Promise.resolve(),
	} as unknown as InteractiveModeContext;
	const guest = new CollabGuestLink(ctx);
	return {
		guest,
		session,
		dispose: async () => {
			await guest.leave("test cleanup").catch(() => {});
			await session.dispose().catch(() => {});
			await tempDir.remove().catch(() => {});
		},
	};
}

/** Frames cross real WebCrypto seal and open, which settle on the event loop: wait until `predicate` holds. */
async function settle(predicate: () => boolean, timeoutMs = 10_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await Bun.sleep(1);
	}
	return predicate();
}

let restoreDirs: (() => void) | undefined;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let model: Model;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
	restoreDirs = __saveDirsForTests();
	installInMemoryRelay();
	authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!bundled) throw new Error("expected bundled anthropic model");
	model = bundled;
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	uninstallInMemoryRelay();
	authStorage?.close();
	restoreDirs?.();
}, 30_000);

describe("a terminal guest of a host that sends a title that is no string", () => {
	for (const [index, { label, title }] of TITLES.entries()) {
		const isString = typeof title === "string";
		it(`joins and keeps ${isString ? "a string title" : `no title for ${label}`} from the welcome and a state frame`, async () => {
			const roomId = `older-host-title-${index}`;
			const roomKey = generateRoomKey();
			const socket = new CollabSocket({
				wsUrl: `ws://localhost:8788/r/${roomId}`,
				role: "host",
				key: await importRoomKey(roomKey),
			});
			const opened = Promise.withResolvers<void>();
			socket.onOpen = () => opened.resolve();
			const state = {
				isStreaming: false,
				queuedMessageCount: 0,
				sessionName: title,
				cwd: "/tmp",
				participants: [{ name: "Host", role: "host" }],
			} as unknown as WelcomeState;
			let peer: number | undefined;
			socket.onFrame = (frame, fromPeer) => {
				if (frame.t !== "hello") return;
				peer = fromPeer;
				const header = {
					type: "session",
					version: 3,
					id: "older-host-session",
					timestamp: "2026-11-03T00:00:00Z",
					cwd: "/tmp",
					title,
					titleSource: "user",
				};
				const welcome = {
					t: "welcome",
					proto: COLLAB_PROTO,
					header,
					state,
					agents: [],
					entryCount: 0,
				} as unknown as CollabFrame;
				socket.send(welcome, fromPeer);
			};
			cleanups.push(() => socket.close());
			socket.connect();
			await opened.promise;

			const harness = makeGuest(model, modelRegistry);
			cleanups.push(harness.dispose);
			const joined = await harness.guest
				.join(formatCollabLink("ws://localhost:8788", roomId, roomKey))
				.then(() => "done", rejection);
			await settle(() => harness.guest.state !== null);
			const afterWelcome = {
				sessionName: heldName(harness.guest),
				replicaName: harness.session.sessionManager.getSessionName() ?? "none",
			};

			socket.send({ t: "state", state: { ...state, queuedMessageCount: 5 } } as CollabFrame, peer);
			const applied = await settle(() => harness.guest.state?.queuedMessageCount === 5);
			const afterState = { applied, sessionName: heldName(harness.guest) };

			expect({ joined, afterWelcome, afterState }).toEqual({
				joined: "done",
				afterWelcome: {
					sessionName: isString ? title : "none",
					replicaName: isString ? title : "none",
				},
				afterState: { applied: true, sessionName: isString ? title : "none" },
			});
		}, 30_000);
	}
});
