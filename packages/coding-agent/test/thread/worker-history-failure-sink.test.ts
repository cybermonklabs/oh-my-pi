/**
 * Contract: a guard failure that a session manager homed on a worker threw and no route there delivered reaches the
 * main thread's sink (the TUI's error display, RPC's notice frame), never the worker's stderr, which lands under the
 * TUI.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
// Load the session layer first: it closes the services import cycle in the order the app uses.
import {
	captureHistoryFailureSink,
	HISTORY_FAILURE_KINDS,
	HISTORY_FAILURE_LABELS,
	writeSessionReadFromItsCut,
} from "../helpers/history-failure";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { IrcBus } from "../../src/irc/bus";
import { HistoryGuardRevokedError, SessionHistoryNotLoadedError } from "../../src/session/session-history-error";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { HistorySinkProbe, HistorySinkProbeGlobals } from "../fixtures/history-failure-sink-worker";

let fixtureDir: TempDir;
let fixtureFile: string;
const cleanups: Array<() => unknown> = [];

beforeAll(async () => {
	fixtureDir = TempDir.createSync("@omp-worker-history-sink-");
	fixtureFile = await writeSessionReadFromItsCut(fixtureDir.path());
	return () => fixtureDir.remove();
});

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

async function startWorker(): Promise<HistorySinkProbe> {
	const probe = Promise.withResolvers<HistorySinkProbe>();
	const probeService: ThreadService = {
		name: "history-sink-probe",
		globals: (): HistorySinkProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/history-failure-sink-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, probeService],
		initTimeoutMs: 20_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return probe.promise;
}

describe("a worker's history-failure sink", () => {
	// If this regresses, the worker writes the failure to its stderr, under main's TUI, and main's sink never gets it.
	it.each(HISTORY_FAILURE_KINDS)(
		"sends a %s a worker-homed manager threw and no route delivered to main's sink",
		async kind => {
			const sink = captureHistoryFailureSink();
			cleanups.push(sink.restore);
			const probe = await startWorker();

			// The worker sent the report before its reply over the same ordered link: main handled it first.
			const failure = await probe.failUndelivered(kind, fixtureFile, fixtureDir.path());

			expect(failure.stderrWrites).toBe(0);
			expect(sink.reports).toHaveLength(1);
			const [report] = sink.reports;
			expect(report!.work).toContain(HISTORY_FAILURE_LABELS[kind]);
			expect(report!.error).toBeInstanceOf(
				kind === "fence" ? SessionHistoryNotLoadedError : HistoryGuardRevokedError,
			);
			expect(report!.error.message).toBe(failure.message);
		},
		60_000,
	);
});
