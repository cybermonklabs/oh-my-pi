/**
 * Round 3 review: the size of each compaction's record in a 5-day long role session at 12 cards an hour, under the
 * bounded rules (`relayRules`) and the reducer (`relayReducer`) declared for the two extensions' kind names (here
 * neutral names of the same lengths), built by this review's own
 * generator from the size section of the round 2 review (each hour: 12 cards with their delivery, replay and
 * consumer-state records, 4 turns, a person's message, a command with two receipts, an answers read, a gated write
 * and two phase-stall records; every 6 hours a follow change, a replay state, a held and a handed notice and a phase
 * reminder; a compaction every 4 hours keeping the last turn). Every record must be under RESUME_RECORD_MAX_BYTES as
 * the writer measures it, and the readers must agree with a full read. Then the cap itself: a record of exactly
 * 262,144 bytes is written whole and without a warning, one of 262,145 is written without its id set, and one that is
 * over the cap without its id set is left out, each of the two with its warning; those sessions use fixed entry ids.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { RESUME_RECORD_MAX_BYTES, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readSessionReducer, registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { logger, stringifyDeepJson } from "@oh-my-pi/pi-utils";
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
					readSessionReducer(REAL_REDUCER, all.slice(fileCut), branch.slice(cut), Date.now(), { events }),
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

	let warn: ReturnType<typeof spyOn<typeof logger, "warn">>;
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
