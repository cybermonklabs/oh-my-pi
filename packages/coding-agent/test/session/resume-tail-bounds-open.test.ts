import { describe, expect, it } from "bun:test";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	ANTHROPIC_NATIVE_KEPT_NONE,
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
	user,
} from "./resume-tail-fixture";

for (const reason of [
	"native summary rejected by Anthropic",
	"later compaction before the bound",
	"usage window before retained side calls",
] as const) {
	describe(`real bounded open: ${reason}`, () => {
		it("loads complete history and gives the full open's context, usage and first request", async () => {
			using dir = TempDir.createSync("@omp-resume-bound-");
			registerFoldedCards();
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), {
				newest: reason === "native summary rejected by Anthropic" ? "unreplayable" : "keeps",
			});
			undo();
			const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			expect(manager.isHistoryLoaded()).toBe(false);
			if (reason !== "native summary rejected by Anthropic") {
				// A host using complete history can send a new compaction whose replay reaches past this guest's bound.
				const hostFile = dir.join("host.jsonl");
				await Bun.write(hostFile, await Bun.file(fixture.file).bytes());
				const host = await SessionManager.open(hostFile, dir.path(), new FullReadStorage(), {
					suppressBreadcrumb: true,
				});
				const reset = deterministic(REOPEN_IDS);
				try {
					const modelBound = reason === "later compaction before the bound";
					const id = host.appendCompaction(
						"a later summary reaching before the bound",
						undefined,
						modelBound ? "" : fixture.olderRequest,
						1000,
						modelBound
							? { preserveData: ANTHROPIC_NATIVE_KEPT_NONE, providerReplayThroughEntryId: fixture.olderRequest }
							: {},
					);
					const entry = withoutResumeRecord(host.getEntry(id) as CompactionEntry) as CompactionEntry;
					// The copied host has the same session id: release its writer claim before the guest appends.
					await host.close();
					manager.ingestReplicatedEntry(entry);
					manager.appendMessage(user("a request after the host compacted"));
					await manager.flush();
					expect(manager.isHistoryLoaded()).toBe(false);
					if (modelBound) {
						// The native compaction resets usage, so only the model-context reader needs the older replay.
						expect(manager.readReducer(usageReducer).activeModelUsage).toEqual([]);
						expect(() => manager.buildSessionContext()).toThrow(SessionHistoryNotLoadedError);
					} else {
						expect(() => manager.readReducer(usageReducer)).toThrow(SessionHistoryNotLoadedError);
					}
				} finally {
					await host.close();
					reset();
				}
			}
			const bytes = await Bun.file(fixture.file).bytes();
			const answers: string[] = [];
			const requests: string[] = [];
			for (const [storage, supplied] of [
				[new FileSessionStorage(), manager],
				[new FullReadStorage(), undefined],
			] as const) {
				await Bun.write(fixture.file, bytes);
				const reset = deterministic(REOPEN_IDS + 0x10000);
				const before = { ...SessionManager.transcriptLoads };
				const fences = SessionManager.historyFenceHits.total;
				const opened = await openAgentSession(fixture.file, dir.path(), storage, { sessionManager: supplied });
				try {
					expect(opened.manager.isHistoryLoaded()).toBe(true);
					if (supplied) {
						expect(SessionManager.transcriptLoads.history - before.history).toBe(1);
						expect(SessionManager.historyFenceHits.total - fences).toBeGreaterThan(0);
					}
					const errors: unknown[] = [];
					await initializeExtensions(opened.session, {
						reportSendError: (_action, error) => errors.push(error),
						reportRuntimeError: error => errors.push(error),
					});
					expect(errors).toEqual([]);
					const usage = opened.manager.readReducer(usageReducer);
					if (reason === "usage window before retained side calls") {
						expect(usage.activeModelUsage.map(call => call.input)).toEqual([5, 5, 5]);
					}
					answers.push(JSON.stringify({ messages: opened.session.messages, usage }));
					await opened.session.prompt("the first request after the bounded open");
					expect(opened.requests).toHaveLength(1);
					requests.push(JSON.stringify(opened.requests[0]));
					console.log(
						`bounded fallback ${reason} ${supplied ? "partial" : "full"}: ${JSON.stringify({
							partial: SessionManager.transcriptLoads.partial - before.partial,
							full: SessionManager.transcriptLoads.full - before.full,
							history: SessionManager.transcriptLoads.history - before.history,
							fences: SessionManager.historyFenceHits.total - fences,
						})}`,
					);
				} finally {
					await opened.close();
					reset();
				}
			}
			expect(answers[0]).toBe(answers[1]);
			expect(requests[0]).toBe(requests[1]);
		}, 180_000);
	});
}
