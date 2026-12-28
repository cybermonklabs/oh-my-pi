import { describe, expect, it } from "bun:test";
import { memoryTranscriptReducer, memoryTranscriptWindow } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { extractMessagesFrom } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import { branchFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { semanticSessionValue } from "./reducer-readers";
import {
	deterministic,
	FIXED_NOW,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
	openFullReference,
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
	getExpectedFile: true,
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
};

// A reader may answer asynchronously (`readReducerAsync`, `readReducerWindow`, `readFullRetentionMessages`); the census
// compares what it resolves to.
type Read = (manager: SessionManager) => unknown;

/** Each item in the order of its census JSON, so a Map's entries and a Set's values compare whatever order holds them. */
function sortedByCensusJson(items: readonly unknown[]): unknown[] {
	return items
		.map(item => [censusJson(item) ?? "", item] as const)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, item]) => item);
}

/**
 * A census answer as JSON with each Map written as its sorted entries and each Set as its sorted values: plain
 * `JSON.stringify` writes both as `{}`, so a partial open's wrong credential pins would compare equal to a full open's.
 */
function censusJson(value: unknown): string | undefined {
	return JSON.stringify(value, (_key, item) =>
		item instanceof Map ? sortedByCensusJson([...item]) : item instanceof Set ? sortedByCensusJson([...item]) : item,
	);
}

/** The record-free form of a census answer ({@link semanticSessionValue}), with its Maps and Sets as their contents. */
function recordFreeValue(value: unknown): unknown {
	const text = censusJson(value);
	return semanticSessionValue(text === undefined ? undefined : JSON.parse(text));
}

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

// Turn iterators and maps into the values their consumers actually read.
const REDUCED: Record<string, Read> = {
	getUsageStatistics: manager => manager.getUsageStatistics(),
	readReducer: manager => manager.readReducer(branchFactsReducer),
	readReducerAsync: manager => manager.readReducerAsync(branchFactsReducer, undefined),
	getInjectedTtsrRules: manager => manager.getInjectedTtsrRules(),
	getCredentialPins: manager => [...manager.getCredentialPins()],
	getLastModelChangeRole: manager => manager.getLastModelChangeRole(),
	getSessionLocalModelChange: manager => manager.getSessionLocalModelChange(),
	getConversationTip: manager => manager.getConversationTip(),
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
			{ recallTurns: WINDOW_RECALL_TURNS },
			memoryTranscriptWindow,
			FIXED_NOW + 24 * 60 * 60_000,
		),
	readMaintenanceReducerWindow: manager =>
		manager.readMaintenanceReducerWindow(
			memoryTranscriptReducer,
			{ recallTurns: WINDOW_RECALL_TURNS },
			memoryTranscriptWindow,
			"maintenance",
			FIXED_NOW + 24 * 60 * 60_000,
		),
	captureReducerBranch: readFrozenBranchFallback,
	readReducerBranchFallback: readFrozenBranchFallback,
	// The messages a full-session Hindsight retain sends, as it extracts them (`hindsight/state.ts`). Its resident tail
	// and their versions are the manager's own loaded entries, which a partial open holds fewer of by design.
	readFullRetentionMessages: async manager =>
		extractMessagesFrom((await manager.readFullRetentionMessages()).messages, 0),
};

describe("partial session entry-accessor census", () => {
	it("exercises every runtime entry reader against a full open and fences older-history queries", async () => {
		using dir = TempDir.createSync("@omp-resume-accessors-");
		const undo = deterministic();
		const fixture = await generateEveryKindSession(dir.path());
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
		const methods = Object.getOwnPropertyNames(SessionManager.prototype).filter(name => {
			const descriptor = Object.getOwnPropertyDescriptor(SessionManager.prototype, name);
			return typeof descriptor?.value === "function" && /^(get|build|snapshot|read|capture)[A-Z]/.test(name);
		});
		const reads: [string, Read, boolean][] = [];
		for (const name of methods) {
			if (Object.hasOwn(METADATA, name)) continue;
			const read = fenced[name] ?? REDUCED[name];
			if (!read) throw new Error(`Public entry reader ${name} needs a behavioral census case`);
			reads.push([name, read, Object.hasOwn(fenced, name)]);
		}
		reads.push(
			["getBranch(old)", manager => manager.getBranch(fixture.olderRequest), true],
			["getBranch(missing)", manager => manager.getBranch("not-in-the-file"), true],
			["buildSessionContext(model)", manager => manager.buildSessionContext(), false],
			// The history replay's bounded transcript emits messages only from an entry after the cut, yet its
			// thinking level, models and compaction state still come from the whole branch.
			[
				"buildSessionContext(transcript from an entry after the cut)",
				manager => {
					const fromCut = manager.getBranchFromCut();
					return manager.buildSessionContext({
						transcript: true,
						includeTranscriptEntryIds: true,
						transcriptFromEntryId: fromCut[Math.floor(fromCut.length / 2)]?.id,
					});
				},
				true,
			],
		);
		const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		let oracle: SessionManager | undefined;
		try {
			oracle = await openFullReference(fixture.file, dir.path(), bytes);
			for (const [name, read, mustFence] of reads) {
				await Bun.write(fixture.file, bytes);
				const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					expect(manager.isHistoryLoaded(), name).toBe(false);
					const expected = censusJson(await read(full));
					const semanticExpected = recordFreeValue(await read(oracle));
					const fences = SessionManager.historyFenceHits.total;
					if (mustFence) {
						expect(() => read(manager), name).toThrow(SessionHistoryNotLoadedError);
						expect(SessionManager.historyFenceHits.total - fences, name).toBe(1);
						await manager.loadHistory();
					} else {
						expect(censusJson(await read(manager)), name).toBe(expected);
						expect(recordFreeValue(await read(manager)), `${name}: record-free answer`).toEqual(semanticExpected);
						expect(manager.isHistoryLoaded(), name).toBe(false);
						expect(SessionManager.historyFenceHits.total - fences, name).toBe(0);
					}
					expect(censusJson(await read(manager)), name).toBe(expected);
					expect(recordFreeValue(await read(manager)), `${name}: complete record-free answer`).toEqual(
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
