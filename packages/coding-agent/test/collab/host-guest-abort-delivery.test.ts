/**
 * Contract: a history-guard failure a writable guest's interrupt meets counts as delivered only once the host's real
 * socket queue wrote the error frame. A frame the queue refuses (the guest left before the abort settled) or discards
 * before its write (a `peer-left` while it is sealed) leaves the failure to the process sink.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	type HistoryFailureKind,
	macrotask,
	meetHistoryFailure,
	type OpenedFromCut,
	openFromCut,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import { FakeWebSocket, installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

let host: CollabHost | undefined;
let fixtureDir: TempDir;
let fixtureFile: string;
let opened: OpenedFromCut | undefined;

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-collab-abort-delivery-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
	host = undefined;
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (host) await host.stop("test cleanup").catch(() => {});
	await opened?.manager.close();
	opened = undefined;
	uninstallInMemoryRelay();
	AgentRegistry.resetGlobalForTests();
});

/** A host context whose session's abort waits for `abort`, resolving `asked` once a guest asks for it. */
function hostContext(asked: PromiseWithResolvers<void>, abort: Promise<void>): InteractiveModeContext {
	const sessionId = `sess-${crypto.randomUUID()}`;
	return {
		settings: Settings.isolated(),
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => "/tmp/collab-abort-delivery-test",
			snapshotForReplication: () => ({
				header: { type: "session", id: sessionId, timestamp: "2026-07-20T00:00:00Z", cwd: "/tmp/collab-abort" },
				entries: [],
			}),
		},
		session: {
			isSessionTransitioning: false,
			isStreaming: false,
			queuedMessageCount: 0,
			sessionName: "abort-delivery-test",
			model: undefined,
			thinkingLevel: undefined,
			subscribe: () => () => {},
			emitNotice: () => {},
			promptCustomMessage: () => Promise.resolve(),
			abort: () => {
				asked.resolve();
				return abort;
			},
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

/** What happens to the guest between its interrupt and the abort's rejection. */
type GuestFate =
	| "stays"
	| "leaves before the abort settles"
	| "leaves while the error frame is sealed"
	| "leaves while sealed, after a turn end reported the failure";

/**
 * A guest joins over the in-memory relay as peer 1 and, with the room's write token, asks to interrupt; the host's
 * socket keeps its real queue. The session's abort then rejects with `kind`'s failure as a session manager throws and
 * records it; once the error frame's fate is known, that manager's ledger flushes. Answers the failure, the error
 * frames the host handed its socket, what the socket answered for each, and the sink's reports.
 */
async function interruptThenFail(kind: HistoryFailureKind, fate: GuestFate) {
	const session = await openFromCut(fixtureFile, fixtureDir.path());
	opened = session;
	const asked = Promise.withResolvers<void>();
	const abort = Promise.withResolvers<void>();
	const originalConnect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		return originalConnect.call(this);
	});
	host = new CollabHost(hostContext(asked, abort.promise));
	try {
		await host.start("ws://localhost:8788");
	} finally {
		capture.mockRestore();
	}
	if (!transport) throw new Error("host transport missing");
	const socket = transport;
	const guest = new FakeWebSocket("ws://localhost:8788/r/room");
	await macrotask();
	expect(guest.peerId).toBe(1);
	const sendDelivered = socket.sendDelivered.bind(socket);
	const delivered = spyOn(socket, "sendDelivered").mockImplementation((frame, peer) => {
		const settled = sendDelivered(frame, peer);
		// The relay's `peer-left` lands after the queue admitted the frame and before its sealed envelope is written.
		if (fate === "leaves while sealed, after a turn end reported the failure") session.manager.flushHistoryFailures();
		if (fate !== "stays" && fate !== "leaves before the abort settles") socket.dropPeer(peer ?? 0);
		return settled;
	});
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	socket.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken }, 1);
	socket.onFrame!({ t: "abort" }, 1);
	await asked.promise;
	if (fate === "leaves before the abort settles") {
		guest.close();
		await macrotask();
		expect(socket.isServing(1)).toBe(false);
	}
	const sink = captureHistoryFailureSink();
	try {
		const error = meetHistoryFailure(kind, opened);
		abort.reject(error);
		await macrotask();
		const answers = await Promise.all(delivered.mock.results.map(result => result.value as Promise<boolean>));
		await macrotask();
		opened.manager.flushHistoryFailures();
		return { error, frames: delivered.mock.calls, answers, reports: sink.reports };
	} finally {
		sink.restore();
		guest.close();
	}
}

describe("a writable guest's interrupt that meets a recorded history-guard failure", () => {
	// If this regresses, a failure whose error frame the socket wrote is reported a second time.
	it.each(HISTORY_FAILURE_KINDS)("reports a %s whose error frame the socket wrote nowhere else", async kind => {
		const { error, frames, answers, reports } = await interruptThenFail(kind, "stays");

		expect(frames).toEqual([[{ t: "error", message: expect.stringContaining(error.message) }, 1]]);
		expect(answers).toEqual([true]);
		expect(reports).toEqual([]);
	});

	// If this regresses, the queue's refusal of a frame for a guest that left counts as delivered, so the failure
	// reaches nobody.
	it.each(HISTORY_FAILURE_KINDS)(
		"sends a %s whose guest left before the abort settled to the process sink",
		async kind => {
			const { error, frames, answers, reports } = await interruptThenFail(kind, "leaves before the abort settles");

			expect(frames).toEqual([[{ t: "error", message: expect.stringContaining(error.message) }, 1]]);
			expect(answers).toEqual([false]);
			expect(reports).toEqual([{ work: "Collab guest abort", error }]);
		},
	);

	// If this regresses, a frame the queue admitted counts as delivered though `dropPeer` discarded it before the
	// write, so the failure reaches nobody.
	it.each(HISTORY_FAILURE_KINDS)(
		"sends a %s whose admitted error frame was dropped before its write to the process sink",
		async kind => {
			const { error, frames, answers, reports } = await interruptThenFail(
				kind,
				"leaves while the error frame is sealed",
			);

			expect(frames).toEqual([[{ t: "error", message: expect.stringContaining(error.message) }, 1]]);
			expect(answers).toEqual([false]);
			expect(reports).toEqual([{ work: "Collab guest abort", error }]);
		},
	);

	// If this regresses, a frame dropped after a turn end's flush already reported its failure sends the failure to the
	// sink a second time.
	it.each(HISTORY_FAILURE_KINDS)(
		"reports a %s once where a turn end reported it before its frame was dropped",
		async kind => {
			const { error, answers, reports } = await interruptThenFail(
				kind,
				"leaves while sealed, after a turn end reported the failure",
			);

			expect(answers).toEqual([false]);
			expect(reports).toEqual([{ work: expect.stringContaining("Session"), error }]);
		},
	);
});
