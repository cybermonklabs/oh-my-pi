import { describe, expect, it } from "bun:test";
import { branchFactsReducer } from "@oh-my-pi/pi-coding-agent/session/open-facts";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	deterministic,
	FullReadStorage,
	generateEveryKindSession,
	openAgentSession,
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
};

type Read = (manager: SessionManager) => unknown;

// Turn iterators and maps into the values their consumers actually read.
const REDUCED: Record<string, Read> = {
	getUsageStatistics: manager => manager.getUsageStatistics(),
	readReducer: manager => manager.readReducer(branchFactsReducer),
	getInjectedTtsrRules: manager => manager.getInjectedTtsrRules(),
	getCredentialPins: manager => [...manager.getCredentialPins()],
	getLastModelChangeRole: manager => manager.getLastModelChangeRole(),
	getSessionLocalModelChange: manager => manager.getSessionLocalModelChange(),
	getConversationTip: manager => manager.getConversationTip(),
	getLeafEntry: manager => manager.getLeafEntry(),
	getBranchFromCut: manager => manager.getBranchFromCut(),
	buildTranscriptSinceCompaction: manager => manager.buildTranscriptSinceCompaction(),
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
		);
		const full = await SessionManager.open(fixture.file, dir.path(), new FullReadStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			for (const [name, read, mustFence] of reads) {
				await Bun.write(fixture.file, bytes);
				const manager = await SessionManager.open(fixture.file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					expect(manager.isHistoryLoaded(), name).toBe(false);
					const expected = JSON.stringify(read(full));
					const fences = SessionManager.historyFenceHits.total;
					if (mustFence) {
						expect(() => read(manager), name).toThrow(SessionHistoryNotLoadedError);
						expect(SessionManager.historyFenceHits.total - fences, name).toBe(1);
						await manager.loadHistory();
					} else {
						expect(JSON.stringify(read(manager)), name).toBe(expected);
						expect(manager.isHistoryLoaded(), name).toBe(false);
						expect(SessionManager.historyFenceHits.total - fences, name).toBe(0);
					}
					expect(JSON.stringify(read(manager)), name).toBe(expected);
				} finally {
					await manager.close();
				}
			}
		} finally {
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
