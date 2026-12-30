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
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, type WriteTextAtomicOptions } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";
import { HIGH_WATER_MARK, instrumentRelay } from "./helpers/throttled-host";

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
			replicationView: 0,
			snapshotForReplication: () => ({ ...snapshot, isCurrent: () => true }),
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
function makeCancelledSwitchGuestContext(
	switchSession: () => Promise<boolean>,
	events: string[],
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
			newSession: () => Promise.resolve(),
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
		renderInitialMessages: () => {},
		syncRunningSubagentBadge: () => {},
		setCollabGuest: (guest: InteractiveModeContext["collabGuest"]) => {
			Object.assign(ctx, { collabGuest: guest });
		},
		reloadTodos: () => Promise.resolve(),
		showStatus: (status: string) => events.push(`status:${status}`),
		updateEditorTopBorder: () => {},
		updateEditorBorderColor: () => {},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;
	return ctx;
}

describe("collab chunked welcome (#3144)", () => {
	const snapshot = makeLargeSnapshot();
	let host: CollabHost;
	const guestCleanups: (() => void)[] = [];

	beforeAll(async () => {
		installInMemoryRelay();
		host = new CollabHost(makeHostContext(snapshot));
		await host.start("ws://localhost:8788");
	});

	afterAll(async () => {
		await host.stop("test done");
		uninstallInMemoryRelay();
	});

	afterEach(() => {
		for (const cleanup of guestCleanups.splice(0).reverse()) cleanup();
	});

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
});

for (const refuses of [false, true]) {
	it(`welcomes a peer at the settled live cut of a ${refuses ? "refused" : "successful"} batch`, async () => {
		using dir = TempDir.createSync("@omp-live-welcome-");
		const writing = Promise.withResolvers<void>();
		const finishWrite = Promise.withResolvers<void>();
		const repairing = Promise.withResolvers<void>();
		const finishRepair = Promise.withResolvers<void>();
		const refusal = new Error("fixture refused the batch");
		let phase = 0;
		const storage = new (class extends FileSessionStorage {
			override async writeTextAtomic(file: string, text: string, options?: WriteTextAtomicOptions): Promise<void> {
				if (phase === 1) {
					phase = 2;
					writing.resolve();
					await finishWrite.promise;
					if (refuses) throw refusal;
				} else if (phase === 2 && refuses) {
					phase = 3;
					repairing.resolve();
					await finishRepair.promise;
				}
				await super.writeTextAtomic(file, text, options);
			}
		})();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const append = (content: string) => manager.appendMessage({ role: "user", content, timestamp: 1 });
		const root = append("root");
		await manager.ensureOnDisk();
		const header = manager.getHeader();
		if (!header) throw new Error("Expected the persisted host header");
		const ctx = makeHostContext({ header, entries: [] });
		ctx.sessionManager = manager;
		const room = new CollabHost(ctx);
		const sockets: CollabSocket[] = [];
		let batch: Promise<unknown> | undefined;
		const relay = installInMemoryRelay();
		const probe = instrumentRelay(relay, { throttle: false });
		try {
			await room.start("ws://localhost:8788");
			const hostSocket = probe.hostSocket();
			const parsed = parseCollabLink(room.link);
			if ("error" in parsed) throw new Error(parsed.error);
			const key = await importRoomKey(parsed.key);
			const join = (name: string) => {
				const socket = new CollabSocket({ wsUrl: parsed.wsUrl, role: "guest", key });
				const frames: CollabFrame[] = [];
				const welcomed = Promise.withResolvers<void>();
				const ready = Promise.withResolvers<void>();
				const afterCut = Promise.withResolvers<string>();
				socket.onFrame = frame => {
					frames.push(frame);
					if (frame.t === "welcome") welcomed.resolve();
					if (frame.t === "snapshot-chunk" && frame.final) ready.resolve();
					if (
						frame.t === "entry" &&
						frame.entry.type === "message" &&
						frame.entry.message.role === "user" &&
						frame.entry.message.content === "after cut"
					)
						afterCut.resolve(frame.entry.id);
				};
				socket.onOpen = () => socket.send({ t: "hello", proto: COLLAB_PROTO, name });
				sockets.push(socket);
				socket.connect();
				return { frames, welcomed: welcomed.promise, ready: ready.promise, afterCut: afterCut.promise };
			};
			const existing = join("existing");
			await withTimeout(existing.ready, 5000, "existing peer did not join");
			phase = 1;
			let staged!: string;
			batch = manager
				.appendEntriesAtomically(() => {
					staged = append("staged");
				})
				.catch(error => error);
			await withTimeout(writing.promise, 5000, "batch did not enter the write");
			const retained = append("retained");
			const attempted = Promise.withResolvers<void>();
			const original = manager.snapshotForReplication.bind(manager);
			const spy = spyOn(manager, "snapshotForReplication").mockImplementation(() => {
				attempted.resolve();
				return original();
			});
			try {
				const joining = join("joining");
				await withTimeout(attempted.promise, 5000, "hello did not attempt its cut");
				expect(joining.frames.some(frame => frame.t === "welcome")).toBe(false);
				expect(room.participants.map(peer => peer.name)).not.toContain("joining");
				if (!refuses) {
					const send = hostSocket.send.bind(hostSocket);
					hostSocket.send = bytes => {
						send(bytes);
						if (probe.targets.at(-1) !== 0) {
							hostSocket.bufferedAmount = HIGH_WATER_MARK;
							hostSocket.send = send;
						}
					};
				}
				finishWrite.resolve();
				if (refuses) await withTimeout(repairing.promise, 5000, "rollback repair did not start");
				await withTimeout(joining.welcomed, 5000, "settled welcome did not arrive");
				if (!refuses) {
					expect(hostSocket.bufferedAmount).toBe(HIGH_WATER_MARK);
					expect(joining.frames.some(frame => frame.t === "snapshot-chunk")).toBe(false);
				}
				const later = append("after cut");
				hostSocket.bufferedAmount = 0;
				await withTimeout(joining.ready, 5000, "settled snapshot did not arrive");
				const welcomeIndex = joining.frames.findIndex(frame => frame.t === "welcome");
				const entries = joining.frames.flatMap(frame => (frame.t === "snapshot-chunk" ? frame.entries : []));
				expect(entries.map(entry => [entry.id, entry.parentId])).toEqual(
					refuses
						? [
								[root, null],
								[retained, root],
							]
						: [
								[root, null],
								[staged, root],
								[retained, staged],
							],
				);
				expect(
					await withTimeout(
						Promise.all([joining.afterCut, existing.afterCut]),
						5000,
						"post-cut live entry did not arrive",
					),
				).toEqual([later, later]);
				expect(
					joining.frames.slice(welcomeIndex + 1).flatMap(frame => (frame.t === "entry" ? [frame.entry.id] : [])),
				).toEqual([later]);
				expect(existing.frames.flatMap(frame => (frame.t === "entry" ? [frame.entry.id] : []))).toEqual(
					refuses ? [retained, later] : [staged, retained, later],
				);
				finishRepair.resolve();
				expect(await batch).toBe(refuses ? refusal : undefined);
			} finally {
				spy.mockRestore();
			}
		} finally {
			finishWrite.resolve();
			finishRepair.resolve();
			await batch;
			for (const socket of sockets) socket.close();
			await room.stop("test done");
			uninstallInMemoryRelay();
			await manager.close();
		}
	});
}
