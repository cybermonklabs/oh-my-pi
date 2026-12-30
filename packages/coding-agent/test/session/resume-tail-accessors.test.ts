import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { memoryTranscriptReducer, memoryTranscriptWindow } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { extractMessagesFrom } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { branchFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { FORK_CONFLICT_CUSTOM_TYPE, type ForkConflictData } from "@oh-my-pi/pi-coding-agent/session/withheld";
import { todoReducer } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { semanticSessionValue } from "./reducer-readers";
import {
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	openFullReference,
	recordsWithOffsets,
	registerFoldedCards,
	REOPEN_IDS,
} from "./resume-tail-fixture";

// These readers expose header/runtime metadata, not answers derived from entry history.
const METADATA: Record<string, true> = {
	getCwd: true,
	getRecordedCwd: true,
	getAdditionalDirectories: true,
	getTurnBudget: true,
	getStorage: true,
	getSessionDir: true,
	getSessionId: true,
	getJournal: true,
	getLeftSessionsMark: true,
	getLeftSessions: true,
	getSessionFile: true,
	getArtifactsDir: true,
	getSeanceSourceArtifactsDir: true,
	getArtifactManager: true,
	getArtifactPath: true,
	getArtifactContent: true,
	getSessionName: true,
	getPersistenceFailure: true,
	getLeafId: true,
	getHeader: true,
	getTaskSiblingCandidate: true,
	// A count of this manager's own content changes, which its readers compare with itself across an await.
	getContentRevision: true,
	// A count of the store's failed writes, which a writer compares with itself across a write it awaits.
	getPersistenceFailureCount: true,
};

// A reader may answer asynchronously (`readReducerWindow`, `readFullRetentionMessages`); the census compares what it
// resolves to.
type Read = (manager: SessionManager) => unknown;

/**
 * The recall turns the window reader's census case asks for: more user turns than the every-kind session holds from
 * its newest compaction's cut on (about 15), fewer than that and the six before the cut that the bounded memory state
 * keeps by the default settings, so a partial open reads the older bodies by their stored ranges.
 */
const WINDOW_RECALL_TURNS = 18;

/**
 * The frozen branch fallback read as its one consumer (`#readOpenRecallState` in session-tools.ts) reads it: the
 * captured branch folded along its open-time leaf after a planned past-bound refusal, by an operation-local read that
 * loads no history. `captureReducerBranch` and `readReducerBranchFallback` are one pair, so both census names read
 * through it. The census captures each warm entry whole (`entry => entry`): the consumer's projection leaves out only
 * what the recall fold never reads, and this reducer is not that fold.
 */
const readFrozenBranchFallback: Read = manager =>
	manager.readReducerBranchFallback(
		branchFactsReducer,
		undefined,
		manager.captureReducerBranch(entry => entry),
		FIXED_NOW,
		new SessionHistoryNotLoadedError("read the branch facts from before the cut", true),
		"census",
	);

/**
 * The restorable snapshot read as its consumer reads it (`#holdConversation` in agent-session.ts): a transition that
 * loads no history (/new, and a branch with no entry to fork at) takes it right before `newSession` moves the
 * manager to a new journal, and a failure before the transition commits puts the manager back from it
 * (`restoreState`). The census does the same and reads what readers then get: the journal and session the manager
 * is back on, its leaf, the branch from the cut, the facts folded along it and the model's context. A partial open
 * must come back answering them as a full open does, still partial, with no history read; the snapshot's own
 * entries are not compared, since a partial open holds fewer of them before the cut by design.
 */
const readRestoredAfterMove: Read = async manager => {
	const snapshot = manager.captureRestorableState();
	await manager.newSession();
	if (manager.getSessionFile() === snapshot.sessionFile) {
		throw new Error("newSession left the manager on the journal the snapshot names");
	}
	manager.restoreState(snapshot);
	return {
		sessionFile: manager.getSessionFile(),
		sessionId: manager.getSessionId(),
		leafId: manager.getLeafId(),
		branchFromCut: manager.getBranchFromCut(),
		facts: manager.readReducer(branchFactsReducer),
		context: manager.buildSessionContext(),
	};
};

// Turn iterators and maps into the values their consumers actually read.
const REDUCED: Record<string, Read> = {
	getUsageStatistics: manager => manager.getUsageStatistics(),
	readReducer: manager => manager.readReducer(branchFactsReducer),
	getInjectedTtsrRules: manager => manager.getInjectedTtsrRules(),
	getCredentialPins: manager => [...manager.getCredentialPins()],
	getLastModelChangeRole: manager => manager.getLastModelChangeRole(),
	getSessionLocalModelChange: manager => manager.getSessionLocalModelChange(),
	getConversationTip: manager => manager.getConversationTip(),
	// The HUD's reading of the list the session restores, as the interactive mode reads it at startup.
	getTodoHud: manager => manager.getTodoHud(manager.readReducer(todoReducer, undefined).phases),
	getLeafEntry: manager => manager.getLeafEntry(),
	getBranchSelectionVersion: manager => manager.getBranchSelectionVersion(),
	getBranchFromCut: manager => manager.getBranchFromCut(),
	// The branch as far back as the manager holds it, never fenced: a partial open holds fewer entries before the cut
	// by design, and each ends with the branch from the cut.
	getLoadedBranch: manager => manager.getLoadedBranch().slice(-manager.getBranchFromCut().length),
	buildTranscriptSinceCompaction: manager => manager.buildTranscriptSinceCompaction(),
	// A read time after the records were built, the same for both opens: the answer's document time is the read's.
	readReducerWindow: manager =>
		manager.readReducerWindow(
			memoryTranscriptReducer,
			{ recallTurns: WINDOW_RECALL_TURNS, resolveAppendResults: true, resolveDocuments: true },
			memoryTranscriptWindow,
			FIXED_NOW + 24 * 60 * 60_000,
		),
	captureRestorableState: readRestoredAfterMove,
	captureReducerBranch: readFrozenBranchFallback,
	readReducerBranchFallback: readFrozenBranchFallback,
	// The messages a full-session Hindsight retain sends, as it extracts them (`hindsight/state.ts`). Its resident tail
	// and their versions are the manager's own loaded entries, which a partial open holds fewer of by design.
	readFullRetentionMessages: async manager =>
		extractMessagesFrom((await manager.readFullRetentionMessages()).messages, 0),
};

/**
 * Withhold the newest user request of the session at `file` as another writer's merge does: a `fork_conflict` record
 * appended at the end, parented to the last record, that names the request. The request lies after the newest
 * compaction's cut, so the session still opens from that cut (a decision that names an entry before the cut has the
 * session read whole). Returns the request's id and the persistence key that a live copy of its message carries,
 * which `getWithheldEntryIdByMessageKey` maps back to the request.
 */
async function withholdNewestRequest(file: string): Promise<{ id: string; key: string }> {
	const records = (await recordsWithOffsets(file)).map(record => record.entry);
	const header = records.find(entry => entry.type === "session");
	const request = records.findLast(
		(entry): entry is SessionMessageEntry => entry.type === "message" && entry.message.role === "user",
	);
	const key = request && sessionMessagePersistenceKey(request.message);
	if (!header || !request || key === undefined) throw new Error("The fixture must have a header and a user request");
	const data: ForkConflictData = {
		conflictId: "census-withheld-request",
		entryId: request.id,
		journal: { path: file, sessionId: header.id },
		linePosition: 0,
	};
	const record = {
		type: "custom",
		customType: FORK_CONFLICT_CUSTOM_TYPE,
		data,
		id: "censwith",
		parentId: records.at(-1)!.id,
		timestamp: new Date(FIXED_NOW).toISOString(),
	};
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
	return { id: request.id, key };
}

describe("partial session entry-accessor census", () => {
	it("exercises every runtime entry reader against a full open and fences older-history queries", async () => {
		using dir = TempDir.createSync("@omp-resume-accessors-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path(), { invalidOlder: true });
		const withheld = await withholdNewestRequest(fixture.file);
		const bytes = await Bun.file(fixture.file).bytes();
		undo();
		const fenced: Record<string, Read> = {
			getEntries: manager => manager.getEntries(),
			getBranch: manager => manager.getBranch(),
			getBranchView: manager => manager.getBranchView(),
			getEntry: manager => manager.getEntry(fixture.olderRequest),
			getChildren: manager => manager.getChildren(fixture.olderRequest),
			getLabel: manager => manager.getLabel(fixture.olderRequest),
			getTree: manager => manager.getTree(),
			snapshotForReplication: manager => manager.snapshotForReplication(),
			buildSessionContext: manager => manager.buildSessionContext({ transcript: true }),
			captureState: manager => manager.captureState().entries,
		};
		// The cases that name what this session holds.
		const answered: Record<string, Read> = {
			...REDUCED,
			// The entry that a live copy of the withheld request maps to, by the key the copy carries.
			getWithheldEntryIdByMessageKey: manager => manager.getWithheldEntryIdByMessageKey(withheld.key),
			// The summaries the session takes as invalid, those before the cut included, as a set.
			getInvalidCompactionIds: manager => [...manager.getInvalidCompactionIds()].sort(),
		};
		const methods = Object.getOwnPropertyNames(SessionManager.prototype).filter(name => {
			const descriptor = Object.getOwnPropertyDescriptor(SessionManager.prototype, name);
			return typeof descriptor?.value === "function" && /^(get|build|snapshot|read|capture)[A-Z]/.test(name);
		});
		const reads: [string, Read, boolean][] = [];
		for (const name of methods) {
			if (Object.hasOwn(METADATA, name)) continue;
			const read = fenced[name] ?? answered[name];
			if (!read) throw new Error(`Public entry reader ${name} needs a behavioral census case`);
			reads.push([name, read, Object.hasOwn(fenced, name)]);
		}
		reads.push(
			["getBranch(old)", manager => manager.getBranch(fixture.olderRequest), true],
			["getBranch(missing)", manager => manager.getBranch("not-in-the-file"), true],
			["buildSessionContext(model)", manager => manager.buildSessionContext(), false],
		);
		const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		let oracle: SessionManager | undefined;
		try {
			oracle = await openFullReference(fixture.file, dir.path(), bytes);
			// The request is withheld: the reader names it, where a session that withholds nothing answers undefined.
			expect(full.getWithheldEntryIdByMessageKey(withheld.key)).toBe(withheld.id);
			// The older compaction is invalid: the reader names it, where a session with no invalid summary names none.
			expect([...full.getInvalidCompactionIds()]).toEqual([fixture.older]);
			for (const [name, read, mustFence] of reads) {
				await Bun.write(fixture.file, bytes);
				const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					expect(manager.isHistoryLoaded(), name).toBe(false);
					const expected = JSON.stringify(await read(full));
					const semanticExpected = semanticSessionValue(await read(oracle));
					const fences = SessionManager.historyFenceHits.total;
					if (mustFence) {
						expect(() => read(manager), name).toThrow(SessionHistoryNotLoadedError);
						expect(SessionManager.historyFenceHits.total - fences, name).toBe(1);
						await manager.loadHistory();
					} else {
						expect(JSON.stringify(await read(manager)), name).toBe(expected);
						expect(semanticSessionValue(await read(manager)), `${name}: record-free answer`).toEqual(
							semanticExpected,
						);
						expect(manager.isHistoryLoaded(), name).toBe(false);
						expect(SessionManager.historyFenceHits.total - fences, name).toBe(0);
					}
					expect(JSON.stringify(await read(manager)), name).toBe(expected);
					expect(semanticSessionValue(await read(manager)), `${name}: complete record-free answer`).toEqual(
						semanticExpected,
					);
				} finally {
					await manager.close();
				}
			}
		} finally {
			await oracle?.close();
			await full.close();
		}
	}, 120_000);

	it("keeps cloned managers partial and independently loads their older entries", async () => {
		using dir = TempDir.createSync("@omp-resume-clone-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		undo();
		const source = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		const clone = source.cloneCurrentSession({ persist: false });
		try {
			expect(source.isHistoryLoaded()).toBe(false);
			expect(clone.isHistoryLoaded()).toBe(false);
			expect(clone.readReducer(branchFactsReducer)).toEqual(source.readReducer(branchFactsReducer));
			expect(() => clone.captureState()).toThrow(SessionHistoryNotLoadedError);
			await clone.loadHistory();
			expect(clone.getEntry(fixture.olderRequest)?.type).toBe("message");
			expect(clone.captureState().entries.some(entry => entry.id === fixture.olderRequest)).toBe(true);
			expect(source.isHistoryLoaded()).toBe(false);
			expect(() => source.getEntry(fixture.olderRequest)).toThrow(SessionHistoryNotLoadedError);
		} finally {
			await clone.close();
			await source.close();
		}
	}, 120_000);

	it("applies the same fence to the actual extension session handle", async () => {
		using dir = TempDir.createSync("@omp-resume-handle-");
		registerFoldedCards();
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
		undo();
		const reset = deterministic(REOPEN_IDS);
		const opened = await openAgentSession(fixture.file, dir.path(), new FileSessionStorage());
		try {
			const handle = opened.session.extensionRunner!.createContext().sessionManager;
			expect(opened.manager.isHistoryLoaded()).toBe(false);
			expect(() => handle.getEntries()).toThrow(SessionHistoryNotLoadedError);
			expect(() => handle.getEntry(fixture.olderRequest)).toThrow(SessionHistoryNotLoadedError);
			await opened.manager.loadHistory();
			expect(handle.getEntry(fixture.olderRequest)?.type).toBe("message");
		} finally {
			await opened.close();
			reset();
		}
	}, 120_000);
});
