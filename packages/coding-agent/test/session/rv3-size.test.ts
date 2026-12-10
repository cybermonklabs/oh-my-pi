/**
 * The size of each compaction's record in a 5-day role session at 12 cards an hour, under bounded relay rules and a
 * reducer. Each hour includes delivery and replay records, consumer state, four turns, command receipts, answers,
 * a gated write and phase-stall records; every six hours includes follow changes, replay state, held and handed
 * notices, and a phase reminder. A compaction every four hours keeps the last turn. The readers must agree with a
 * full read and every record must stay under RESUME_RECORD_MAX_BYTES.
 * The cap boundary uses fixed entry ids: a record of exactly
 * 262,144 bytes is written whole and without a warning, one of 262,145 is written without its id set, and one that is
 * over the cap without its id set is left out, each of the two with its warning; those sessions use fixed entry ids.
 * The growth case writes sessions with 100, 1,000 and 10,000 entries before the cut and the same window, and one with
 * 1,000 and a wider window, and holds each record's growth to the figures resume-record.ts states.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { memoryTranscriptReducer } from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	RESUME_RECORD_MAX_BYTES,
	RESUME_RECORD_PRE_CUT_ENTRY_BYTES,
	RESUME_RECORD_WINDOW_ENTRY_BYTES,
	readResumeRecord,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	readSessionReducer,
	registerSessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type PackedOrigins,
	USAGE_ORIGIN_STORED_BYTES,
	unpackOrigins,
	usageReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-usage";
import {
	TURN_PERSISTENCE_STORED_MAX_BYTES,
	turnPersistenceReducer,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { logger, stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";
import { type RelayKinds, relayReads, relayReducer, relayRules, withRelayReducer } from "./resume-record-relay-kinds";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-01T00:00:00.000Z");
afterAll(() => setSystemTime());

/** The two extensions' kind names, as neutral names of the same lengths. */
const REAL: RelayKinds = {
	managed: "phases-managed-session",
	roleClaim: "relay-role-claim",
	handled: "relay-commands-handled-attempt",
	receipt: "relay-commands-command-receipt",
	cardDelivered: "relay-card-delivered",
	replayDelivered: "relay-replay-delivered",
	replayState: "relay-replay-state",
	replayNotice: "relay-replay-notice",
	consumer: "relay-consumer-state",
	answers: "relay-answers-sent",
	message: "relay-message",
	askReminder: "commands-ask-reminder",
	gate: "advisor-gate",
	gateRecord: "advisor-gate-record",
	phaseStall: "phases-phase-stall",
	phaseReminder: "phases-phase-reminder",
};
for (const [name, spec] of relayRules(REAL)) registerCarryRule(name, spec);
const REAL_REDUCER = relayReducer(REAL);
registerSessionReducer(REAL_REDUCER);

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-5",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	};
}

/** The record's bytes as `buildResumeRecord` measures them. */
const writerBytes = (record: unknown) => Buffer.byteLength(stringifyDeepJson(record) ?? "", "utf8");

function roleSession(cardsPerHour: number, hours: number) {
	setSystemTime(new Date(START));
	const s = SessionManager.inMemory();
	const id = s.getSessionId();
	s.appendModelChange("anthropic/claude-opus-4-5");
	s.appendCustomEntry(REAL.managed, { session_id: id });
	s.appendCustomEntry(REAL.roleClaim, { role: "implementer", session_id: id, client_instance_id: "pod-1" });
	const rows: { hour: number; bytes: number | undefined; differ: string[] }[] = [];
	let card = 0;
	let seq = 0;
	for (let hour = 0; hour < hours; hour++) {
		let keep = "";
		for (let minute = 0; minute < 60; minute++) {
			setSystemTime(new Date(START + hour * HOUR + minute * 60_000));
			if (minute % (60 / cardsPerHour) === 0) {
				const event = `ev-${++card}`;
				s.appendCustomMessageEntry(
					REAL.message,
					`relay:\n  from: commands\n  topic: notifications.commands.issue.tasks-${card}\n${"card text ".repeat(100)}`,
					true,
					{ event_id: event, relayCard: true, handOver: false },
				);
				s.appendCustomEntry(REAL.cardDelivered, { event_id: event, at: Date.now() });
				s.appendCustomEntry(REAL.replayDelivered, { event_id: event, at: Date.now() });
				s.appendCustomEntry(REAL.consumer, { session_id: id, resume: { stream_id: "s1", seq: ++seq } });
			}
			if (minute % 15 === 7) {
				const turn = s.appendMessage({
					role: "user",
					content: `turn ${hour}:${minute} ${"u".repeat(400)}`,
					timestamp: Date.now(),
				});
				if (minute === 52) keep = turn;
				s.appendMessage(assistant(`reply ${hour}:${minute} ${"a".repeat(800)}`));
			}
			if (minute === 25) {
				s.appendMessage({ role: "user", content: `person: ${"p".repeat(200)}`, timestamp: Date.now() });
				s.appendCustomEntry(REAL.handled, { attempt: 1, message_id: `m-${hour}` });
				const receipt = { session_id: id, message_id: `cmd-${hour}`, attempt: 1 };
				s.appendCustomEntry(REAL.receipt, {
					...receipt,
					state: "pending",
					body: "/status",
					confirmed_at_ms: Date.now(),
				});
				s.appendCustomEntry(REAL.receipt, { ...receipt, state: "spent" });
				s.appendCustomEntry(REAL.answers, { after: `user\n${Date.now()}`, blocks: [`answer ${"z".repeat(1500)}`] });
				s.appendCustomEntry(REAL.gate, {
					tool: "commands",
					toolCallId: `g-${hour}`,
					decision: "allow",
					reviewedText: "r".repeat(2500),
				});
			}
			if (minute === 5 || minute === 35) {
				s.appendCustomEntry(REAL.phaseStall, {
					state: "waiting",
					count: hour,
					reported: false,
					lastMessage: "l".repeat(250),
				});
			}
			if (minute === 40 && hour % 6 === 1) {
				const topics = Array.from({ length: 6 }, (_, n) => `notifications.commands.issue.tasks-${hour * 10 + n}.>`);
				s.appendCustomEntry(REAL.consumer, {
					session_id: id,
					resume: { stream_id: "s1", seq },
					follows: Object.fromEntries(topics.map(topic => [topic, Date.now()])),
				});
				s.appendCustomEntry(REAL.replayState, { topics });
				s.appendCustomEntry(REAL.replayNotice, { id: `n-${hour}`, content: "relay: the stream was recreated" });
				if (hour > 6) s.appendCustomEntry(REAL.replayNotice, { id: `n-${hour - 6}`, handed: true });
				s.appendCustomMessageEntry(REAL.phaseReminder, `You owe work. ${"w".repeat(1800)}`, true);
			}
		}
		if (hour % 4 === 3) {
			setSystemTime(new Date(START + (hour + 1) * HOUR - 500));
			const compactionId = s.appendCompaction(`through ${hour}`, undefined, keep, 100_000);
			const compaction = s.getEntry(compactionId) as CompactionEntry;
			const record = readResumeRecord(compaction, id);
			const differ: string[] = [];
			if (record) {
				const all = s.getEntries();
				const branch = s.getBranch();
				const cut = compactionKeptStart(branch, compaction, branch.indexOf(compaction));
				const fileCut = all.indexOf(branch[cut]!);
				const resumed = [...record.carried.map(item => item.entry), ...all.slice(fileCut)];
				const onPath = new Set([
					...record.carried.filter(item => item.onPath).map(item => item.entry.id),
					...branch.slice(cut).map(entry => entry.id),
				]);
				const events = branch
					.slice(cut)
					.flatMap(entry =>
						entry.type === "custom_message" && entry.customType === REAL.message
							? [String((entry.details as { event_id: string }).event_id)]
							: [],
					);
				const full = relayReads(REAL, all, branch, Date.now(), id, events);
				const part = withRelayReducer(
					relayReads(
						REAL,
						resumed,
						resumed.filter(entry => onPath.has(entry.id)),
						Date.now(),
						id,
						events,
					),
					readSessionReducer(REAL_REDUCER, all.slice(fileCut), branch.slice(cut), Date.now(), { events }, id),
				);
				for (const key of Object.keys(full) as (keyof typeof full)[]) {
					if (JSON.stringify(full[key]) !== JSON.stringify(part[key])) differ.push(key);
				}
			}
			rows.push({ hour: hour + 1, bytes: record && writerBytes(compaction.resume), differ });
		}
	}
	return rows;
}

describe("the record of a 5-day long role session at 12 cards an hour, under the bounded rules", () => {
	it("is under RESUME_RECORD_MAX_BYTES at every compaction, with a full read's answers", () => {
		const rows = roleSession(12, 120);
		console.log(`12/h, 5 days: ${rows.map(row => `${row.hour}h=${row.bytes ?? "none"}`).join(" ")}`);
		console.log(`largest: ${Math.max(...rows.map(row => row.bytes ?? 0))} of ${RESUME_RECORD_MAX_BYTES}`);
		expect(rows.length).toBe(30);
		for (const row of rows) {
			expect(row.bytes).toBeDefined();
			expect(row.bytes!).toBeLessThan(RESUME_RECORD_MAX_BYTES);
			expect(row.differ).toEqual([]);
		}
	}, 300_000);
});

describe("the cap the writer uses", () => {
	/** The `n`th of a fixed sequence of UUIDs: entry ids are their last 8 characters. */
	const fixedUuid = (n: number): `${string}-${string}-${string}-${string}-${string}` =>
		`00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

	/**
	 * A session whose record carries one unruled entry with `pad` characters, compacted at a fixed time, with the same
	 * entry ids every time. The record's compressed reducer states hold entry ids, and their stored size moves by a
	 * base64 step or two with the ids, so two sessions with random ids differ by a few bytes besides the pad.
	 */
	function padded(pad: number) {
		setSystemTime(new Date(START));
		let next = 0;
		const ids = spyOn(crypto, "randomUUID").mockImplementation(() => fixedUuid(next++));
		try {
			const s = SessionManager.inMemory();
			s.appendCustomEntry("rv3.unruled-pad", { pad: "p".repeat(pad) });
			const kept = s.appendMessage({ role: "user", content: "kept", timestamp: START });
			const id = s.appendCompaction("c", undefined, kept, 1);
			return (s.getEntry(id) as CompactionEntry).resume;
		} finally {
			ids.mockRestore();
		}
	}

	let warn: Mock<typeof logger.warn>;
	beforeEach(() => {
		warn = spyOn(logger, "warn");
	});
	afterEach(() => warn.mockRestore());
	/** The warnings the writer gave for records past the cap, as `[message, details]`. */
	const capWarnings = () => warn.mock.calls.filter(([message]) => String(message).startsWith("Compaction"));

	it("is 262,144 bytes: at it the record is whole, one byte over it goes without its id set, then is left out", () => {
		expect(RESUME_RECORD_MAX_BYTES).toBe(262_144);
		const base = writerBytes(padded(1000));
		const exact = 1000 + (RESUME_RECORD_MAX_BYTES - base);
		const atCap = padded(exact);
		expect(writerBytes(atCap)).toBe(RESUME_RECORD_MAX_BYTES);
		expect(atCap?.ids).toBeDefined();
		expect(capWarnings()).toEqual([]);
		const over = padded(exact + 1);
		expect(over).toBeDefined();
		expect(over?.ids).toBeUndefined();
		expect(capWarnings().map(([message]) => message)).toEqual([
			"Compaction resume record written without its id set: the id set takes it past its size cap",
		]);
		expect(capWarnings()[0]?.[1]).toMatchObject({
			bytes: RESUME_RECORD_MAX_BYTES + 1,
			capBytes: RESUME_RECORD_MAX_BYTES,
		});
		const idBytes = writerBytes(atCap) - writerBytes({ ...atCap, ids: undefined });
		expect(padded(exact + idBytes + 10)).toBeUndefined();
		expect(capWarnings().map(([message]) => message)).toEqual([
			"Compaction resume record written without its id set: the id set takes it past its size cap",
			"Compaction written without its resume record: the record passes its size cap",
		]);
	});
});

describe("the record's growth with the entries before its cut and with its window", () => {
	/** The last turns before the cut: the window of the default memory settings (3 retain turns, 2 overlap, 1 more). */
	const LAST_TURNS = 6;

	/**
	 * The record of a session written through `SessionManager` on file storage, so its window items carry their stored
	 * line ranges as a production record's do, read back from its compaction's stored line: a model change,
	 * request/reply pairs (each reply with usage, as a model's reply has), then {@link LAST_TURNS} last turns, each a
	 * request, `toolCalls` tool calls with their results, and a reply; `beforeCut` entries in all before the kept
	 * request the compaction keeps from.
	 */
	async function generatedRecord(beforeCut: number, toolCalls: number): Promise<ResumeRecord> {
		using dir = TempDir.createSync("@omp-record-growth-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			manager.appendModelChange("anthropic/claude-opus-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const request = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
			const filler = beforeCut - 1 - LAST_TURNS * (2 + 2 * toolCalls);
			for (let n = 0; n < filler; n++) {
				manager.appendMessage(n % 2 === 0 ? request(`request ${n}`) : assistant(`reply ${n}`));
			}
			for (let turn = 0; turn < LAST_TURNS; turn++) {
				manager.appendMessage(request(`last request ${turn}`));
				for (let call = 0; call < toolCalls; call++) {
					// An Anthropic-shaped tool call id.
					const id = `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
					const calling: AssistantMessage = {
						...assistant(`calling ${call}`),
						content: [
							{ type: "text", text: `calling ${call}` },
							{ type: "toolCall", id, name: "read", arguments: { path: "notes.md" } },
						],
						stopReason: "toolUse",
					};
					manager.appendMessage(calling);
					manager.appendMessage({
						role: "toolResult",
						toolCallId: id,
						toolName: "read",
						content: [{ type: "text", text: "the notes" }],
						isError: false,
						timestamp: Date.now(),
					});
				}
				manager.appendMessage(assistant(`last reply ${turn}`));
			}
			// Every line is written, so the record's window items carry their stored ranges.
			await manager.flush();
			const kept = manager.appendMessage(request("kept"));
			const compactionId = manager.appendCompaction("summary", undefined, kept, 10);
			await manager.flush();
			const stored = (await Bun.file(file).text())
				.split("\n")
				.filter(text => text.includes(compactionId))
				.map(text => JSON.parse(text) as { type?: string; id?: string })
				.find((entry): entry is CompactionEntry => entry.type === "compaction" && entry.id === compactionId);
			if (!stored?.resume) throw new Error(`Expected the compaction of ${beforeCut} entries to carry its record`);
			return stored.resume;
		} finally {
			await manager.close();
		}
	}

	/**
	 * What the case bounds of `record`, printed as one `RECORD_GROWTH` line as the measurement probe prints it: its
	 * counts, its bytes, `core.turn-persistence`'s stored bytes, and `core.usage`'s origins with its stored bytes.
	 */
	function partsOf(point: string, record: ResumeRecord) {
		const states: Record<string, { raw: number; stored: number }> = {};
		for (const [id, stored] of Object.entries(record.reducers.states)) {
			const raw = Bun.zstdDecompressSync(Buffer.from(stored, "base64")).byteLength;
			states[id] = { raw, stored: Buffer.byteLength(stored, "utf8") };
		}
		const { journal } = decodeReducerState(record.reducers, memoryTranscriptReducer.id) as { journal: unknown[] };
		const { origins: packed } = decodeReducerState(record.reducers, usageReducer.id) as { origins: PackedOrigins };
		const origins = Object.keys(unpackOrigins(packed) ?? {}).length;
		const parts = {
			series: "generated",
			point,
			entriesBeforeCut: record.entryCount,
			windowEntries: journal.length,
			recordBytes: writerBytes(record),
			idSet: { filters: record.ids?.filters.length ?? 0, bytes: record.ids ? writerBytes(record.ids) : 0 },
			states,
			usageOrigins: { count: origins, bytes: writerBytes(packed) },
		};
		console.log(`RECORD_GROWTH ${JSON.stringify(parts)}`);
		return {
			...parts,
			filters: states[turnPersistenceReducer.id]!.stored,
			usage: { origins, stored: states[usageReducer.id]!.stored },
		};
	}

	it("keeps its growth within the stated figures, under a quarter of its cap at 10,000 entries", async () => {
		// The clock moves, as a real session's does: an earlier case of this file left it fixed.
		setSystemTime();
		const at100 = partsOf("pre-cut-100", await generatedRecord(100, 0));
		const at1000 = partsOf("pre-cut-1000", await generatedRecord(1_000, 0));
		const at10000 = partsOf("pre-cut-10000", await generatedRecord(10_000, 0));
		const wider = partsOf("window-tool-calls-4", await generatedRecord(1_000, 4));
		// The pre-cut series keeps one window; the last pair varies the window with the entries before the cut fixed.
		expect([at100.windowEntries, at10000.windowEntries]).toEqual([at1000.windowEntries, at1000.windowEntries]);
		expect(wider.entriesBeforeCut).toBe(at1000.entriesBeforeCut);
		expect(wider.windowEntries).toBeGreaterThan(at1000.windowEntries);
		// The turn-persistence filters are one fixed allowance, within their stated maximum at every size.
		for (const point of [at100, at1000, at10000, wider]) {
			expect(point.filters).toBeLessThanOrEqual(TURN_PERSISTENCE_STORED_MAX_BYTES);
		}
		expect(wider.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
			RESUME_RECORD_WINDOW_ENTRY_BYTES * (wider.windowEntries - at1000.windowEntries) +
				(wider.filters - at1000.filters),
		);
		expect(at10000.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
			RESUME_RECORD_PRE_CUT_ENTRY_BYTES * (at10000.entriesBeforeCut - at1000.entriesBeforeCut) +
				TURN_PERSISTENCE_STORED_MAX_BYTES,
		);
		// `core.usage` keeps every origin, each in at most the bytes session-usage.ts states.
		expect(at10000.usage.stored - at1000.usage.stored).toBeLessThanOrEqual(
			USAGE_ORIGIN_STORED_BYTES * (at10000.usage.origins - at1000.usage.origins),
		);
		// Room for long sessions: a record past its cap means a full open on every resume.
		expect(at10000.recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 4);
	}, 600_000);
});
