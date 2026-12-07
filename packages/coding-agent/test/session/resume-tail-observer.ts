/**
 * Test-only observer usable by source and compiled hosts. Load it last with --extension and set
 * OMP_TEST_RESUME_OBSERVATIONS to an owned JSONL file. It imports SDK types only: counters come
 * from the actual context manager's constructor, never another copy of the SDK module.
 */
import * as fs from "node:fs/promises";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";

interface ObservedEntries {
	entries: number;
	compactionId?: string;
}

const observedEntries: SessionReducer<ObservedEntries, ObservedEntries> = {
	id: "fixture.resume-host-observer",
	version: 1,
	scope: "file",
	retains: "the entry count and newest compaction id of the file",
	init: () => ({ entries: 0 }),
	step(state, entry) {
		state.entries++;
		if (entry.type === "compaction") state.compactionId = entry.id;
	},
	read: state => ({ ...state }),
	validate: (state): state is ObservedEntries =>
		typeof state === "object" &&
		state !== null &&
		Number.isSafeInteger(Reflect.get(state, "entries")) &&
		(Reflect.get(state, "compactionId") === undefined || typeof Reflect.get(state, "compactionId") === "string"),
};

export interface ResumeHistoryObservation {
	phase: string;
	sessionId: string;
	loaded: boolean;
	loads: { partial: number; full: number; history: number; recovery: number };
	fences: number;
	fenceOperations: Record<string, number>;
	fallbacks: Record<string, number>;
	entries: number;
	recordDigest?: string;
}

export default function resumeHistoryObserver(pi: ExtensionAPI): void {
	const output = process.env.OMP_TEST_RESUME_OBSERVATIONS;
	if (!output) throw new Error("Set OMP_TEST_RESUME_OBSERVATIONS to an owned JSONL output file");
	pi.registerSessionReducer(observedEntries);
	const observe = async (phase: string, manager: SessionManager): Promise<void> => {
		const host = manager.constructor as typeof SessionManager;
		if (
			typeof host.transcriptLoads?.partial !== "number" ||
			typeof host.transcriptLoads.full !== "number" ||
			typeof host.transcriptLoads.history !== "number" ||
			typeof host.transcriptLoads.recovery !== "number" ||
			typeof host.historyFenceHits?.total !== "number"
		) {
			throw new Error("The actual host SessionManager does not expose the required history counters");
		}
		const state = manager.readReducer(observedEntries);
		// The newest compaction belongs to the real loaded tail. No older-entry accessor is used.
		const compaction = state.compactionId ? manager.getEntry(state.compactionId) : undefined;
		const observation: ResumeHistoryObservation = {
			phase,
			sessionId: manager.getSessionId(),
			loaded: manager.isHistoryLoaded(),
			loads: { ...host.transcriptLoads },
			fences: host.historyFenceHits.total,
			fenceOperations: { ...host.historyFenceHits.byOperation },
			fallbacks: { ...host.historyFallbacks },
			entries: state.entries,
			recordDigest: compaction?.type === "compaction" ? compaction.resume?.reducers.digest : undefined,
		};
		await fs.appendFile(output, `${JSON.stringify(observation)}\n`);
	};
	pi.on("session_start", async (_event, ctx) => {
		const manager = ctx.sessionManager as SessionManager;
		if (process.env.OMP_TEST_RESUME_PREPARE_RECORD === "1") {
			// Build through this child's real manager under its actual registrations and active settings.
			await manager.loadHistory("preparing the RPC fixture's actual child declarations");
			const previous = manager.getBranch().findLast(entry => entry.type === "compaction");
			if (previous?.type !== "compaction") throw new Error("The preparation fixture needs an existing compaction");
			manager.appendCompaction(
				previous.summary,
				previous.shortSummary,
				previous.firstKeptEntryId,
				previous.tokensBefore,
				{
					details: previous.details,
					fromExtension: previous.fromExtension,
					preserveData: previous.preserveData,
					method: previous.method,
					providerReplayThroughEntryId: previous.providerReplayThroughEntryId,
					tokensAfter: previous.tokensAfter,
				},
			);
			await manager.flush();
			await observe("prepared", manager);
			return;
		}
		await observe("session_start", manager);
	});
	pi.on("before_provider_request", async (_event, ctx) => {
		await observe("before_provider_request", ctx.sessionManager as SessionManager);
	});
	pi.on("after_provider_response", async (_event, ctx) => {
		await observe("after_provider_response", ctx.sessionManager as SessionManager);
	});
	pi.registerCommand("resume-reader-status", {
		description: "Write the test host's current history counters without loading older entries",
		handler: async (_args, ctx) => {
			await observe("status", ctx.sessionManager as SessionManager);
		},
	});
}
