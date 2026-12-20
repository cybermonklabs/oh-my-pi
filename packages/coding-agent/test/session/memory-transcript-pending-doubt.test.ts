/**
 * A claim of an append document's operation whose refusal a resume record dropped past the 16 refusals it keeps is
 * doubtful: a full read counts it as refused, and the record's summary cannot tell. Until a marker of its own operation
 * settles it, a read of the document from the record fences (`MEMORY_REFUSED_DROPPED`); once a marker refuses that
 * operation again, the read from the record answers as a full read, and fences no more.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendDocumentId,
	persistAppendClaim,
	persistAppendMarker,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import {
	MEMORY_REFUSED_DROPPED,
	type MemoryTranscriptQuery,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	fullReadSessionReducer,
	pastReducerBound,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readFromRecord } from "./reducer-readers";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const SCOPE = "pod-bank";
/** The memory settings Legion's pods run with: Hindsight, appended to after every user turn, with no overlap turns. */
const POD_MEMORY_SETTINGS = {
	"memory.backend": "hindsight",
	"hindsight.retainMode": "append",
	"hindsight.retainEveryNTurns": 1,
	"hindsight.retainOverlapTurns": 0,
};

afterEach(() => {
	setSystemTime();
	resetSettingsForTest();
});

function user(session: SessionManager, text: string): string {
	return session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
}

function reply(session: SessionManager, text: string): string {
	return session.appendMessage({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-pod",
		usage: {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
}

/** A claim of `operation` of the scope's document, its window through `last`, which a send of the window writes. */
function claim(session: SessionManager, last: string, operation: string): void {
	persistAppendClaim(session, {
		version: 1,
		scopeCodes: toCodes(SCOPE),
		lastEntryCodes: toCodes(last),
		documentCodes: toCodes(appendDocumentId(session.getSessionId(), SCOPE)),
		operationCodes: toCodes(operation),
		replace: false,
		parts: [`window through ${last}`],
		sourceTime: Date.now(),
		sessionIdCodes: toCodes(session.getSessionId()),
		metadata: {},
		entities: [{ text: "src/refused.ts", type: "file" }],
	});
}

/** The bank's refusal of `operation`, its marker at the scope's position `last`. */
function refusal(session: SessionManager, last: string, operation: string): void {
	persistAppendMarker(session, {
		version: 1,
		scopeCodes: toCodes(SCOPE),
		lastEntryCodes: toCodes(last),
		documentCodes: toCodes(appendDocumentId(session.getSessionId(), SCOPE)),
		lastOperationCodes: toCodes(operation),
		openOperationCodes: [],
		replaceNext: false,
		refused: true,
	});
}

/** A document's reads: whether it holds a written claim, its text as a replace sends it, and its entities. */
function documentQueries(session: SessionManager): Record<string, MemoryTranscriptQuery> {
	const documentId = appendDocumentId(session.getSessionId(), SCOPE);
	return {
		state: { scope: SCOPE, documentId, metadataOnly: true },
		text: { scope: SCOPE, documentId, documentText: true },
		entities: {
			scope: SCOPE,
			documentId,
			documentEntities: true,
			documentRequest: { replace: false, parts: [], entities: [] },
		},
	};
}

function compact(session: SessionManager, summary: string): CompactionEntry {
	return session.getEntry(
		session.appendCompaction(summary, undefined, user(session, `kept ${summary}`), 100),
	) as CompactionEntry;
}

describe("a pending claim of an operation whose refusal a record dropped", () => {
	// If this regresses, a resume reads the whole session for the document of every Hindsight append after the bank's
	// marker settled the doubtful claim, though no doubt is left: the read from the record fences where a full read
	// answers, at each append until the next record is built from every entry.
	it("reads from the record as a full read does, with no fence, once a marker of its own operation refuses it", async () => {
		setSystemTime(new Date(NOW));
		using settingsDir = TempDir.createSync("@omp-pending-doubt-settings-");
		await Settings.init({ agentDir: settingsDir.path(), inMemory: true, overrides: POD_MEMORY_SETTINGS });
		const s = SessionManager.inMemory("/work");
		user(s, "question 1");
		const a1 = reply(s, "answer 1");
		// The bank refused 40 windows: the record keeps the newest 16 refused operations, and a filter of the others.
		for (let n = 1; n <= 40; n++) {
			claim(s, a1, `op-${n}`);
			refusal(s, a1, `op-${n}`);
		}
		const first = compact(s, "first");
		// A claim of the oldest refused operation, which only the record's filter holds: pending, and doubtful.
		const a2 = reply(s, "answer 2");
		claim(s, a2, "op-1");
		const queries = documentQueries(s);
		const full = (query: MemoryTranscriptQuery) =>
			fullReadSessionReducer(memoryTranscriptReducer, s.getEntries(), s.getBranch(), Date.now(), query);
		const doubt = pastReducerBound(memoryTranscriptReducer, MEMORY_REFUSED_DROPPED).message;
		for (const query of [queries.state!, queries.entities!]) {
			expect(() => readFromRecord(s, first.id, memoryTranscriptReducer, query)).toThrow(doubt);
		}
		// The next record holds the doubtful claim pending, across its cut.
		const second = compact(s, "second");
		const stored = decodeReducerState(second.resume!.reducers, memoryTranscriptReducer.id) as {
			documents: { pending: { unsure?: true }[] }[];
		};
		expect(stored.documents[0]!.pending.map(pending => pending.unsure)).toEqual([true]);
		// The bank refuses the claim: a marker of its own operation settles it.
		refusal(s, reply(s, "answer 3"), "op-1");
		for (const [name, query] of Object.entries(queries)) {
			const expected = full(query);
			expect({ name, read: readFromRecord(s, second.id, memoryTranscriptReducer, query) }).toEqual({
				name,
				read: expected,
			});
			expect({ name, read: readFromRecord(s, first.id, memoryTranscriptReducer, query) }).toEqual({
				name,
				read: expected,
			});
		}
		expect(full(queries.state!).appendState).toMatchObject({ written: false, lastOperationId: "op-1" });
	});
});
