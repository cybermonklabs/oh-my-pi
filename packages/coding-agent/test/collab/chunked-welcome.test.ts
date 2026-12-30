/**
 * Contract: a large session snapshot is delivered as a small `welcome` frame
 * plus a train of `snapshot-chunk` frames, so the guest can clear its 30s
 * first-welcome timeout long before the full transcript arrives — the fix for
 * [#3144](https://github.com/can1357/oh-my-pi/issues/3144) where a multi-MB
 * single-frame welcome timed out on the default relay.
 *
 * The test drives the production `CollabHost` (real sealing, real envelopes)
 * through an in-process relay + fake WebSocket, mirroring the relay's
 * forwarding contract exactly; only the TUI context and the network transport
 * are stubbed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { FailuresAfterCommit } from "@oh-my-pi/pi-coding-agent/session/failures-after-commit";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { createMode, failBashSettleAtCommit, surfaceOf } from "../helpers/interactive-transition-mode";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

// In-memory transport: shared FakeWebSocket + InMemoryRelay harness (see
// ./helpers/in-memory-relay), mirroring the relay's forwarding contract.

// ── Host harness with a configurable transcript ────────────────────────────

interface SizedSnapshot {
	header: { type: "session"; id: string; timestamp: string; cwd: string };
	entries: SessionEntry[];
}

/**
 * Build a synthetic transcript whose total serialized size comfortably
 * exceeds the host's `SNAPSHOT_CHUNK_BYTES` (512 KB), forcing several
 * chunks. Each entry is ~16 KB of repeated text, so 96 entries → ~1.5 MB,
 * cleanly above three chunks without making the test slow.
 */
function makeLargeSnapshot(): SizedSnapshot {
	const body = "x".repeat(16 * 1024);
	const entries: SessionEntry[] = [];
	for (let i = 0; i < 96; i++) {
		entries.push({
			type: "message",
			id: `e${i}`,
			parentId: null,
			timestamp: "2026-06-20T00:00:00Z",
			message: { role: "user", content: body, timestamp: 0 },
		});
	}
	return {
		header: { type: "session", id: "sess-large", timestamp: "2026-06-20T00:00:00Z", cwd: "/tmp" },
		entries,
	};
}

function makeHostContext(snapshot: SizedSnapshot): InteractiveModeContext {
	const ctx = {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionId: () => snapshot.header.id,
			getCwd: () => snapshot.header.cwd,
			snapshotForReplication: () => snapshot,
			onEntryAppended: undefined,
		},
		session: {
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "large",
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
	};
	return ctx as unknown as InteractiveModeContext;
}

function makeFailingGuestContext(failure: Error): InteractiveModeContext {
	const ctx = {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionFile: () => null,
			getCwd: () => process.cwd(),
			switchSession: () => Promise.reject(failure),
		},
		session: {
			newSession: () => Promise.resolve(),
			messages: [],
		},
		statusContainer: { clear: () => {} },
		pendingShellContainer: { clear: () => {} },
		pendingMessagesContainer: { clear: () => {} },
		compactionQueuedMessages: [],
		streamingComponent: undefined,
		streamingMessage: undefined,
		transcriptMessageComponents: new WeakMap(),
		pendingTools: new Map(),
		eventController: {
			handleEvent: () => Promise.resolve(),
			takeDisplaceableComponents: () => [],
			resetTranscriptAnchors: () => {},
		},
		loadingAnimation: undefined,
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			resetActiveTime: () => {},
		},
		ui: { requestRender: () => {} },
		chatContainer: { clear: () => {}, disposeChildren: () => {} },
		resetObserverRegistry: () => {},
		renderInitialMessages: () => {},
		reloadTodos: () => Promise.resolve(),
		syncRunningSubagentBadge: () => {},
		setCollabGuest: (guest: InteractiveModeContext["collabGuest"]) => {
			Object.assign(ctx, { collabGuest: guest });
		},
		showStatus: () => {},
		updateEditorTopBorder: () => {},
		updateEditorBorderColor: () => {},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;
	return ctx;
}
type TransitionReporting = { failuresAfterCommit?: FailuresAfterCommit };

function makeCancelledSwitchGuestContext(
	switchSession: (path: string, options?: TransitionReporting) => Promise<boolean>,
	events: string[],
	newSession: (options?: TransitionReporting) => Promise<boolean | undefined> = () => Promise.resolve(undefined),
): InteractiveModeContext {
	const ctx = {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionFile: () => null,
			getSessionName: () => undefined,
			getCwd: () => process.cwd(),
		},
		session: {
			switchSession,
			newSession,
			messages: [],
			agent: {
				state: { model: undefined },
				setModel: () => events.push("host-model"),
				setThinkingLevel: () => events.push("host-thinking"),
				setDisableReasoning: () => events.push("host-reasoning"),
			},
		},
		statusContainer: { clear: () => events.push("clear-transient-ui") },
		pendingShellContainer: { clear: () => {} },
		pendingMessagesContainer: { clear: () => {} },
		compactionQueuedMessages: [],
		streamingComponent: undefined,
		streamingMessage: undefined,
		transcriptMessageComponents: new WeakMap(),
		pendingTools: new Map(),
		eventController: {
			handleEvent: () => Promise.resolve(),
			takeDisplaceableComponents: () => [],
			resetTranscriptAnchors: () => {},
		},
		loadingAnimation: undefined,
		statusLine: {
			setCollabStatus: () => {},
			invalidate: () => {},
			resetActiveTime: () => {},
			markActivityEnd: () => events.push("host-activity"),
		},
		ui: { requestRender: () => {} },
		chatContainer: { clear: () => {}, disposeChildren: () => {} },
		resetObserverRegistry: () => {},
		renderInitialMessages: () => events.push("render"),
		syncRunningSubagentBadge: () => {},
		setCollabGuest: (guest: InteractiveModeContext["collabGuest"]) => {
			Object.assign(ctx, { collabGuest: guest });
		},
		reloadTodos: () => Promise.resolve(),
		showStatus: (status: string) => events.push(`status:${status}`),
		showError: (message: string) => events.push(`error:${message}`),
		updateEditorTopBorder: () => {},
		updateEditorBorderColor: () => {},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;
	return ctx;
}

// ── Shared host/relay ───────────────────────────────────────────────────────

const snapshot = makeLargeSnapshot();
let host: CollabHost;

beforeAll(async () => {
	installInMemoryRelay();
	host = new CollabHost(makeHostContext(snapshot));
	await host.start("ws://localhost:8788");
});

afterAll(async () => {
	uninstallInMemoryRelay();
	await host.stop("test done");
});

const guestCleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of guestCleanups.splice(0).reverse()) cleanup();
});

describe("collab chunked welcome (#3144)", () => {
	it("releases join ownership when the transport constructor rejects", async () => {
		const original = globalThis.WebSocket;
		const failure = new Error("transport setup failed");
		globalThis.WebSocket = class {
			constructor() {
				throw failure;
			}
		} as unknown as typeof WebSocket;
		const ctx = makeCancelledSwitchGuestContext(async () => true, []);
		const guest = new CollabGuestLink(ctx);
		try {
			await expect(guest.join(host.link)).rejects.toBe(failure);
			expect(ctx.collabGuest).toBeUndefined();
		} finally {
			globalThis.WebSocket = original;
			await guest.leave("test cleanup").catch(() => {});
		}
	});

	it("delivers a small welcome before chunking the transcript across multiple frames", async () => {
		const parsed = parseCollabLink(host.link);
		if ("error" in parsed) throw new Error(parsed.error);
		const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
		const key = await importRoomKey(parsed.key);
		const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
		guestCleanups.push(() => socket.close());

		const frames: CollabFrame[] = [];
		const trainDone = Promise.withResolvers<void>();
		socket.onFrame = frame => {
			frames.push(frame);
			if (frame.t === "snapshot-chunk" && frame.final) trainDone.resolve();
		};
		socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name: "test", writeToken });
		socket.connect();
		await trainDone.promise;

		const welcomeIdx = frames.findIndex(f => f.t === "welcome");
		expect(welcomeIdx).toBeGreaterThanOrEqual(0);
		const welcome = frames[welcomeIdx];
		if (welcome?.t !== "welcome") throw new Error("expected welcome frame");

		expect(welcome.entryCount).toBe(snapshot.entries.length);
		expect(welcome.header.id).toBe(snapshot.header.id);
		// Critical fix: the welcome itself MUST NOT carry the transcript inline —
		// inline bytes were what spent the guest's 30s timeout in #3144.
		const welcomeBytes = JSON.stringify(welcome).length;
		const snapshotBytes = JSON.stringify(snapshot).length;
		expect(welcomeBytes).toBeLessThan(snapshotBytes / 10);

		// The chunk train starts immediately after the welcome and the host
		// queues every chunk synchronously, so no other directed frame may
		// interleave between them.
		const chunks: { entries: SessionEntry[]; final: boolean }[] = [];
		for (let i = welcomeIdx + 1; i < frames.length; i++) {
			const f = frames[i];
			if (f?.t !== "snapshot-chunk") {
				throw new Error(`unexpected ${f?.t ?? "missing"} between welcome and final chunk`);
			}
			chunks.push({ entries: f.entries, final: f.final });
			if (f.final) break;
		}
		// Three+ chunks proves we honor the 512 KB cap with the 1.5 MB transcript;
		// only the last carries `final: true`.
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.at(-1)?.final).toBe(true);
		expect(chunks.slice(0, -1).every(c => !c.final)).toBe(true);

		const flattened: SessionEntry[] = [];
		for (const chunk of chunks) flattened.push(...chunk.entries);
		expect(flattened.length).toBe(snapshot.entries.length);
		expect(flattened.map(e => e.id)).toEqual(snapshot.entries.map(e => e.id));
	});

	it("rejects the pending join when snapshot resume fails", async () => {
		const failure = new Error("replica write failed during snapshot resume");
		const writeSpy = spyOn(Bun, "write").mockRejectedValue(failure);
		const guest = new CollabGuestLink(makeFailingGuestContext(failure));
		const joinAttempt = guest.join(host.link);
		try {
			await expect(
				Promise.race([
					joinAttempt,
					Bun.sleep(250).then(() => {
						throw new Error("join did not reject");
					}),
				]),
			).rejects.toThrow("replica write failed during snapshot resume");
		} finally {
			writeSpy.mockRestore();
			await guest.leave("test cleanup").catch(() => {});
		}
	});
	it("does not clear the old guest session when replica activation is cancelled", async () => {
		const events: string[] = [];
		const guest = new CollabGuestLink(makeCancelledSwitchGuestContext(async () => false, events));
		guest.agentRegistry.register({
			id: "local-agent",
			displayName: "local",
			kind: "main",
			parentId: undefined,
			session: null,
			status: "running",
		});

		const joinAttempt = guest.join(host.link);
		try {
			await expect(joinAttempt).rejects.toThrow("Collab replica activation was cancelled");
			expect(guest.agentRegistry.get("local-agent")).toBeDefined();
			expect(events).not.toContain("clear-transient-ui");
			expect(events).not.toContain("status:Joined collab session");
		} finally {
			await guest.leave("test cleanup").catch(() => {});
		}
	});
	it("applies host state only after the replica activates", async () => {
		const events: string[] = [];
		const guest = new CollabGuestLink(
			makeCancelledSwitchGuestContext(async () => {
				events.push("replica-activated");
				return true;
			}, events),
		);

		try {
			await guest.join(host.link);
			expect(events.indexOf("replica-activated")).toBeGreaterThanOrEqual(0);
			expect(events.indexOf("host-thinking")).toBeGreaterThan(events.indexOf("replica-activated"));
			expect(events.findIndex(event => event.startsWith("status:Joined collab session"))).toBeGreaterThan(
				events.indexOf("host-thinking"),
			);
		} finally {
			await guest.leave("test cleanup").catch(() => {});
		}
	});
	it("shows a failure after the replica activation committed once the replica is rendered", async () => {
		const events: string[] = [];
		const failure = "Switched to session replica, but finishing the switch failed: injected failure after the commit";
		const guest = new CollabGuestLink(
			makeCancelledSwitchGuestContext(async (_path, options) => {
				options?.failuresAfterCommit?.add(failure);
				return true;
			}, events),
		);

		try {
			await guest.join(host.link);
			const shown = events
				.filter(event => event === "render" || event.startsWith("status:") || event.startsWith("error:"))
				.map(event => (event.startsWith("status:Joined collab session") ? "status:Joined collab session" : event));
			expect(shown).toEqual(["render", "status:Joined collab session", `error:${failure}`]);
		} finally {
			await guest.leave("test cleanup").catch(() => {});
		}
	});
	it("shows a failure after the local session's /new committed once the new session is rendered", async () => {
		const events: string[] = [];
		const failure =
			"Started new session local, but finishing the new session failed: injected failure after the commit";
		const newSession = async (options?: TransitionReporting) => {
			events.push("local-new");
			options?.failuresAfterCommit?.add(failure);
			return true;
		};
		// A guest that joined from an unsaved session goes back to a new local session when it leaves.
		const guest = new CollabGuestLink(makeCancelledSwitchGuestContext(async () => true, events, newSession));
		await guest.join(host.link);
		events.length = 0;

		await guest.leave("test done");

		const shown = events.filter(event => event === "local-new" || event === "render" || event.startsWith("error:"));
		expect(shown).toEqual(["local-new", "render", `error:${failure}`]);
	});
	// The join fails on the todo reload after the replica rendered: the replica's switch committed all the same, so its
	// failure is shown once, and the join rejects with the todo failure.
	it("shows a failure after the replica activation committed once when the todo reload after the render rejects", async () => {
		const events: string[] = [];
		const failure = "Switched to session replica, but finishing the switch failed: injected failure after the commit";
		const ctx = makeCancelledSwitchGuestContext(async (_path, options) => {
			options?.failuresAfterCommit?.add(failure);
			return true;
		}, events);
		// Only the replica's reload fails: the local session the failed join goes back to reloads its todos.
		let todoReloads = 0;
		ctx.reloadTodos = async () => {
			todoReloads++;
			if (todoReloads === 1) throw new Error("todos failure");
		};
		const guest = new CollabGuestLink(ctx);

		try {
			await expect(guest.join(host.link)).rejects.toThrow("todos failure");
			expect(events.filter(event => event.startsWith("error:"))).toEqual([`error:${failure}`]);
		} finally {
			await guest.leave("test cleanup").catch(() => {});
		}
	});
	it("shows a failure after the local session's /new committed once when the todo reload after the render rejects", async () => {
		const events: string[] = [];
		const failure =
			"Started new session local, but finishing the new session failed: injected failure after the commit";
		const newSession = async (options?: TransitionReporting) => {
			events.push("local-new");
			options?.failuresAfterCommit?.add(failure);
			return true;
		};
		const ctx = makeCancelledSwitchGuestContext(async () => true, events, newSession);
		const guest = new CollabGuestLink(ctx);
		await guest.join(host.link);
		ctx.reloadTodos = () => Promise.reject(new Error("todos failure"));
		events.length = 0;

		await expect(guest.leave("test done")).rejects.toThrow("todos failure");

		const shown = events.filter(event => event === "local-new" || event === "render" || event.startsWith("error:"));
		expect(shown).toEqual(["local-new", "render", `error:${failure}`]);
	});
});

// The rows above stub the guest's session. Here the guest drives a real one, subscribed to its events as a running TUI
// is, so a failure after a commit that the session both hands the guest and emits as a notice shows twice.
describe("a collab guest over a real session", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("shows a failure after the replica activation committed once", async () => {
		const { mode, session, cleanup } = await createMode({ extensions: true });
		const guest = new CollabGuestLink(mode);
		try {
			failBashSettleAtCommit();
			const seen = surfaceOf(mode, session);

			await guest.join(host.link);

			const moved = `Switched to session ${session.sessionManager.getSessionId()}`;
			const joined = "status: Joined collab session";
			expect(seen.map(line => (line.startsWith(joined) ? joined : line))).toEqual([
				`render: ${session.sessionFile}`,
				joined,
				`error: ${moved}, but finishing the switch failed: injected failure after the commit`,
			]);
		} finally {
			await guest.leave("test cleanup").catch(() => {});
			vi.restoreAllMocks();
			await cleanup();
		}
	});

	it("shows a failure after the local session's /new committed once when the guest leaves", async () => {
		const { mode, session, cleanup } = await createMode();
		const guest = new CollabGuestLink(mode);
		try {
			const seen = surfaceOf(mode, session);
			// A guest that joined from a session with no journal goes back to a new local session when it leaves.
			vi.spyOn(session.sessionManager, "getSessionFile").mockReturnValueOnce(undefined);
			await guest.join(host.link);
			failBashSettleAtCommit();
			seen.length = 0;

			await guest.leave("test done");

			const moved = `Started new session ${session.sessionManager.getSessionId()}`;
			expect(seen).toEqual([
				`render: ${session.sessionFile}`,
				`error: ${moved}, but finishing the new session failed: injected failure after the commit`,
			]);
		} finally {
			await guest.leave("test cleanup").catch(() => {});
			vi.restoreAllMocks();
			await cleanup();
		}
	});
});
