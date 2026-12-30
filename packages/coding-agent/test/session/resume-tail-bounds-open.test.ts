import { describe, expect, it } from "bun:test";
import { withoutResumeRecord } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { COMPACTION_INVALIDATED_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/compaction-provenance";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { CompactionEntry, FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { usageReducer } from "@oh-my-pi/pi-coding-agent/session/session-usage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	ANTHROPIC_NATIVE_KEPT_NONE,
	deterministic,
	FOLDED_CARD_TYPE,
	FullReadStorage,
	generateEveryKindSession,
	type OpenedSession,
	openAgentSession,
	registerFoldedCards,
	REOPEN_IDS,
	openFullReference,
	user,
	withoutResumeRecords,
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
				await Bun.write(fixture.file, supplied ? bytes : withoutResumeRecords(bytes));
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

// If this regresses, a guest read from its newest compaction's cut on beside a host that holds the session's writer
// slot moves to a sibling under a new id before it reads the entries before the cut: the whole body the sibling needs
// then meets the history fence, flush and close reject, and the guest's entries are in no file.
describe("real bounded open beside a host that holds the session", () => {
	it("reads the complete history, then moves to a sibling holding every entry, and writes neither file it left", async () => {
		using dir = TempDir.createSync("@omp-resume-bound-held-");
		registerFoldedCards();
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		undo();
		const guestBytes = await Bun.file(fixture.file).bytes();
		const reference = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		const idsAtOpen = reference.getEntries().map(entry => entry.id);
		await reference.close();
		const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		expect(manager.isHistoryLoaded()).toBe(false);
		const guestId = manager.getSessionId();
		const moves: Array<{ notice: SessionPersistenceNotice; loaded: boolean }> = [];
		manager.onPersistenceNotice(notice => moves.push({ notice, loaded: manager.isHistoryLoaded() }));
		// A host using complete history, on a copy under the same id, holds the session's writer slot from its write on.
		const hostFile = dir.join("host.jsonl");
		await Bun.write(hostFile, guestBytes);
		const host = await SessionManager.open(hostFile, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		const reset = deterministic(REOPEN_IDS);
		let closed = false;
		try {
			const id = host.appendCompaction("a later summary the host holds", undefined, fixture.olderRequest, 1000);
			const hostBytes = await Bun.file(hostFile).bytes();
			manager.ingestReplicatedEntry(withoutResumeRecord(host.getEntry(id) as CompactionEntry) as CompactionEntry);
			const request = manager.appendMessage(user("a request while the host holds the session"));
			await manager.flush();
			const sibling = manager.getSessionFile()!;
			// The move came after the entries before the cut were read, and nothing else moved.
			expect(moves).toEqual([
				{ notice: { reason: "open-elsewhere", from: fixture.file, to: sibling }, loaded: true },
			]);
			expect(manager.getSessionId()).not.toBe(guestId);
			expect(manager.getHeader()?.parentSession).toBe(guestId);
			const whole = await SessionManager.open(sibling, dir.path(), new FullReadStorage(), {
				suppressBreadcrumb: true,
			});
			const oracle = await openFullReference(sibling, dir.path(), await Bun.file(sibling).text());
			try {
				// The move crosses the debt its leave opened: every summary the sibling holds is invalid, and the
				// sibling stores one record that names them, after the guest's two entries (design 3.2; 5.4a).
				const records = Bun.JSONL.parse(await Bun.file(sibling).text()) as FileEntry[];
				const compactions = records.filter(entry => entry.type === "compaction").map(entry => entry.id);
				expect(compactions).toContain(id);
				const markers = records.flatMap(entry =>
					entry.type === "custom" && entry.customType === COMPACTION_INVALIDATED_CUSTOM_TYPE ? [entry] : [],
				);
				expect(markers.map(entry => entry.data)).toEqual([{ compactionIds: compactions }]);
				expect(JSON.stringify(manager.buildSessionContext())).not.toContain("a later summary the host holds");
				// The sibling read whole is the guest's session: every entry the guest had at open, then its two.
				expect(whole.getEntries().map(entry => entry.id)).toEqual([...idsAtOpen, id, request, markers[0]!.id]);
				expect(JSON.stringify(whole.getEntries())).toBe(JSON.stringify(manager.getEntries()));
				expect(whole.getSessionId()).toBe(manager.getSessionId());
				expect(whole.getHeader()?.parentSession).toBe(guestId);
				expect(whole.getLeafId()).toBe(request);
				expect(JSON.stringify(whole.buildSessionContext())).toBe(JSON.stringify(manager.buildSessionContext()));
				expect(manager.buildSessionContext()).toEqual(oracle.buildSessionContext());
				expect(whole.buildSessionContext()).toEqual(oracle.buildSessionContext());
				expect(manager.getUsageStatistics()).toEqual(oracle.getUsageStatistics());
			} finally {
				await oracle.close();
				await whole.close();
			}
			closed = true;
			await manager.close();
			expect(await Bun.file(fixture.file).bytes()).toEqual(guestBytes);
			expect(await Bun.file(hostFile).bytes()).toEqual(hostBytes);
		} finally {
			if (!closed) await manager.close();
			await host.close();
			reset();
		}
	}, 180_000);
});

// If this regresses, a switch into a session read from its newest compaction's cut on fails, or reads history it does
// not need. An Anthropic model cannot replay an OpenAI-native newest compaction: its context starts at the older one,
// before the cut, so the switch must read the history before the cut; it threw SessionHistoryNotLoadedError and rolled
// back instead. Resume records written under other declarations serve no reader: the switch, whose host binds its
// declarations, refuses such a record before it adopts the session and reads the session whole instead, once. A newest
// compaction the model replays needs none of the history before the cut.
describe("real bounded open on a session switch", () => {
	for (const shape of ["unreplayable", "changed carry rule", "keeps"] as const) {
		it(`gives the full read's context and reads history only where it needs it (${shape})`, async () => {
			using dir = TempDir.createSync("@omp-resume-bound-switch-");
			registerFoldedCards();
			const undo = deterministic();
			const fixture = await generateEveryKindSession(dir.path(), {
				newest: shape === "unreplayable" ? "unreplayable" : "keeps",
			});
			undo();
			if (shape === "changed carry rule") registerCarryRule(FOLDED_CARD_TYPE, "all");
			try {
				const bytes = await Bun.file(fixture.file).bytes();
				const contexts: string[] = [];
				for (const [index, storage] of [new FileSessionStorage(), new FullReadStorage()].entries()) {
					const partial = !(storage instanceof FullReadStorage);
					await Bun.write(fixture.file, partial ? bytes : withoutResumeRecords(bytes));
					const reset = deterministic(REOPEN_IDS);
					// The session the switch leaves is in the same directory, so the switch asks for no cwd change.
					const start = SessionManager.create(dir.path(), dir.join(`start-${index}`), storage, {
						suppressBreadcrumb: true,
					});
					start.appendMessage(user("the session the switch leaves"));
					await start.ensureOnDisk();
					const startFile = start.getSessionFile()!;
					await start.close();
					let opened: OpenedSession | undefined;
					try {
						opened = await openAgentSession(startFile, dir.path(), storage);
						const before = { ...SessionManager.transcriptLoads };
						const switched = await opened.session
							.switchSession(fixture.file)
							.catch((error: unknown) => String(error));
						const readsHistory = partial && shape === "unreplayable";
						const readsWhole = !partial || shape === "changed carry rule";
						expect({
							switched,
							file: opened.manager.getSessionFile(),
							partial: SessionManager.transcriptLoads.partial - before.partial,
							full: SessionManager.transcriptLoads.full - before.full,
							history: SessionManager.transcriptLoads.history - before.history,
							historyLoaded: opened.manager.isHistoryLoaded(),
						}).toEqual({
							switched: true,
							file: fixture.file,
							partial: readsWhole ? 0 : 1,
							full: readsWhole ? 1 : 0,
							history: readsHistory ? 1 : 0,
							historyLoaded: readsWhole || readsHistory,
						});
						contexts.push(JSON.stringify(opened.session.messages));
					} finally {
						await opened?.close();
						reset();
					}
				}
				expect(contexts[0]).toBe(contexts[1]);
				// The Anthropic context of the OpenAI-native compaction starts at the older summary.
				expect(contexts[0]).toContain(shape === "unreplayable" ? "summary one" : "summary two");
			} finally {
				registerFoldedCards();
			}
		}, 180_000);
	}
});
