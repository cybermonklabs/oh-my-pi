import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { type ExtensionFactory, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { countUserTurns } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { branchFactsReducer, sessionFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { readModelCandidatesEntry } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { lastSessionTransfer } from "@oh-my-pi/pi-coding-agent/session/session-transfer-marker";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	FIXED_NOW,
	foldedCardsReducer,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	recordsWithOffsets,
	registerFoldedCards,
	REOPEN_IDS,
	type NewestCompaction,
	withoutResumeRecords,
} from "./resume-tail-fixture";
import { branchTimeReducer, branchTimesFullRead, branchTimesInWindow } from "./session-reducers-extension";
import { readFromCutInThisCase } from "../helpers/read-from-cut";

// Cases here that open a session from its newest compaction's cut, the open INFRA-9191 turned off in production, turn
// it on for themselves (`using _cut = readFromCutInThisCase();`). A case without that line runs as production does.

const SHAPES: readonly NewestCompaction[] = [
	"keeps",
	"unreplayable",
	"keeps-none-ended",
	"keeps-none-cut-off",
	"replay-through",
];

describe("full-history reader answers through the real resumed SDK", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
	});

	for (const newest of SHAPES) {
		it(`preserves the readers, hooks and first request with ${newest}`, async () => {
			using _cut = readFromCutInThisCase();
			using dir = TempDir.createSync("@omp-resume-same-");
			registerFoldedCards();
			const cards = { ...foldedCardsReducer, id: `fixture.resume-same.cards.${newest}` };
			const branchTime = { ...branchTimeReducer, id: `fixture.resume-same.branch-time.${newest}` };
			const hookAnswers: string[] = [];
			let hooks = 0;
			const extension: ExtensionFactory = pi => {
				pi.registerSessionReducer(cards);
				pi.registerSessionReducer(branchTime);
				pi.on("session_start", (_event, ctx) => {
					hooks++;
					hookAnswers.push(JSON.stringify(ctx.sessionManager.readReducer(cards)));
				});
			};
			await loadExtensionFromFactory(extension, dir.path(), new EventBus(), new ExtensionRuntime());
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), { newest });
			const writer = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
				suppressBreadcrumb: true,
			});
			// A consumer of branch time must see the later pre-cut timestamp, not just the tail's clock.
			writer.appendCustomMessageEntry("relay-message", "a card after the cut", true, { event_id: "after-cut" });
			await writer.close();
			const bytes = await Bun.file(fixture.file).bytes();
			undo();
			const fileIds = new Set((await recordsWithOffsets(fixture.file)).map(({ entry }) => entry.id));
			const shownId = (id: string | null) => (id === null || fileIds.has(id) ? id : "<minted at open>");
			const answers: string[] = [];
			const requests: string[] = [];
			for (const [storage, full] of [
				[new FileSessionStorage(), false],
				[new FullReadStorage(), true],
			] as const) {
				await Bun.write(fixture.file, full ? withoutResumeRecords(bytes) : bytes);
				const reset = deterministic(REOPEN_IDS);
				hooks = 0;
				const before = { ...SessionManager.transcriptLoads };
				const fences = SessionManager.historyFenceHits.total;
				const opened = await openAgentSession(fixture.file, dir.path(), storage, { extensions: [extension] });
				const phases: unknown[] = [];
				const capture = (phase: string) =>
					phases.push({
						phase,
						loaded: opened.manager.isHistoryLoaded(),
						partial: SessionManager.transcriptLoads.partial - before.partial,
						full: SessionManager.transcriptLoads.full - before.full,
						history: SessionManager.transcriptLoads.history - before.history,
						fences: SessionManager.historyFenceHits.total - fences,
					});
				try {
					const { manager, session } = opened;
					expect(opened.path).toBe(full ? "full" : "partial");
					expect(manager.isHistoryLoaded()).toBe(full || newest === "unreplayable");
					capture("SDK");
					const errors: unknown[] = [];
					await initializeExtensions(session, {
						reportSendError: (_action, error) => errors.push(error),
						reportRuntimeError: error => errors.push(error),
					});
					expect(errors).toEqual([]);
					expect(hooks).toBe(1);
					capture("hooks");
					const facts = manager.readReducer(sessionFactsReducer);
					const branch = manager.readReducer(branchFactsReducer);
					const leaf = manager.getLeafEntry();
					const times = full
						? branchTimesInWindow(branchTimesFullRead(manager.getBranch()), Date.now())
						: manager.readReducer(branchTime);
					expect(times.get("after-cut")).toBe(FIXED_NOW + 3_600_000);
					answers.push(
						JSON.stringify({
							context: manager.buildSessionContext({ model: session.model }),
							messages: session.messages,
							model: `${session.model!.provider}/${session.model!.id}`,
							thinkingLevel: session.thinkingLevel ?? null,
							todoPhases: session.getTodoPhases(),
							checkpoint: session.getCheckpointState() ?? null,
							completedRewind: session.getLastCompletedRewind() ?? null,
							credentialPins: [...manager.getCredentialPins()],
							usage: manager.getUsageStatistics(),
							injectedTtsrRules: manager.getInjectedTtsrRules(),
							assignedRole: manager.getLastModelChangeRole({ skipEphemeral: true }) ?? null,
							sessionInit: full
								? extractSessionInit(manager.getEntries())
								: extractSessionInit(facts.sessionInit ? [facts.sessionInit] : []),
							modelCandidates:
								(full ? readModelCandidatesEntry(manager.getBranch()) : branch.modelCandidates) ?? null,
							transfer: (full ? lastSessionTransfer(manager.getEntries()) : facts.transfer) ?? null,
							title: manager.getSessionName() ?? null,
							leaf: shownId(manager.getLeafId()),
							leafEntry: leaf ? { ...leaf, id: shownId(leaf.id) } : null,
							compactionCount: full
								? manager.getEntries().filter(entry => entry.type === "compaction").length
								: facts.compactions,
							userTurns: full
								? countUserTurns(manager)
								: manager.readReducer(memoryTranscriptReducer, {}).userTurns,
							foldedCards: manager.readReducer(cards),
							newestTimeOnPath: times.get("after-cut"),
						}),
					);
					await session.prompt("the next request");
					expect(opened.requests).toHaveLength(1);
					requests.push(JSON.stringify(opened.requests[0]));
					capture("first request");
					expect(manager.isHistoryLoaded()).toBe(full || newest === "unreplayable");
					if (newest !== "unreplayable") expect(SessionManager.historyFenceHits.total - fences).toBe(0);
					console.log(`resume phases ${newest} ${full ? "full" : "partial"}: ${JSON.stringify(phases)}`);
				} finally {
					await opened.close();
					reset();
				}
			}
			expect(hookAnswers).toEqual(["[1,2]", "[1,2]"]);
			expect(answers[0]).toBe(answers[1]);
			expect(requests[0]).toBe(requests[1]);
		}, 120_000);
	}
});
