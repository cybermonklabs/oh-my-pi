/**
 * Contract: a history-guard failure a writable guest's interrupt meets counts as delivered only when the host's
 * socket took the error frame. A frame the socket does not take (it closed, or reconnects) leaves the failure to the
 * process sink.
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
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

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

/**
 * A writable guest asks to interrupt; the host's socket takes each frame when `takes`. The session's abort then
 * rejects with `kind`'s failure as a session manager throws and records it, and that manager's ledger flushes.
 * Answers the failure, the frames handed to the socket from the rejection on, and the sink's reports.
 */
async function interruptThenFail(kind: HistoryFailureKind, takes: boolean) {
	opened = await openFromCut(fixtureFile, fixtureDir.path());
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
	const send = spyOn(transport, "send").mockImplementation(() => takes);
	spyOn(transport, "sendBatch").mockImplementation(() => {});
	const parsed = parseCollabLink(host.link);
	if ("error" in parsed) throw new Error(parsed.error);
	const writeToken = parsed.writeToken ? Buffer.from(parsed.writeToken).toString("base64url") : undefined;
	transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken }, 1);
	transport.onFrame!({ t: "abort" }, 1);
	await asked.promise;
	const sink = captureHistoryFailureSink();
	try {
		const error = meetHistoryFailure(kind, opened);
		const sent = send.mock.calls.length;
		abort.reject(error);
		await macrotask();
		opened.manager.flushHistoryFailures();
		return { error, frames: send.mock.calls.slice(sent), reports: sink.reports };
	} finally {
		sink.restore();
	}
}

describe("a writable guest's interrupt that meets a recorded history-guard failure", () => {
	// If this regresses, an error frame the socket did not take counts as reported, so the failure reaches nobody.
	it.each(HISTORY_FAILURE_KINDS)(
		"sends a %s whose error frame the socket did not take to the process sink",
		async kind => {
			const { error, frames, reports } = await interruptThenFail(kind, false);

			expect(frames).toEqual([[{ t: "error", message: expect.stringContaining(error.message) }, 1]]);
			expect(reports).toEqual([{ work: "Collab guest abort", error }]);
		},
	);

	// If this regresses, a failure whose error frame the socket took is reported a second time.
	it.each(HISTORY_FAILURE_KINDS)("reports a %s whose error frame the socket took nowhere else", async kind => {
		const { error, frames, reports } = await interruptThenFail(kind, true);

		expect(frames).toEqual([[{ t: "error", message: expect.stringContaining(error.message) }, 1]]);
		expect(reports).toEqual([]);
	});
});
