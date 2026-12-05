/**
 * A long role session with a message relay's and a phase tracker's entry kinds (`resume-record-relay-kinds.ts`):
 * their readers at session start and on the first request, over the record plus the entries from the cut on against
 * a full read, and the size of each compaction's record, first with no carry rule declared for the kinds (every kind
 * is carried wherever it lies), then under the rules `relayRules` declares in the shape `registerCarryRule` takes and
 * the reducer `relayReducer` declares in the shape `registerSessionReducer` takes. At each compaction with a record,
 * each core reducer and the branch-time reducer (`session-reducers-extension.ts`) are compared with the readers they
 * replace, from the record and from a record built from every entry (`compareRecordReads`).
 *
 * The session runs for 5 days with, each hour: `framesPerHour` relay cards (each with its delivery and replay
 * records and a consumer state), 4 turns, a person's message, a command with two receipts, an answers read, a gated
 * write and two phase-stall records; every 6 hours a follow change, a replay state, a held and a handed replay notice
 * and a phase reminder; and a compaction every 4 hours that keeps the last turn.
 */
import { afterAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import { RESUME_RECORD_MAX_BYTES, readResumeRecord } from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readSessionReducer, registerSessionReducer } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { logger } from "@oh-my-pi/pi-utils";
import { BRANCH_TIME_CASE, compareRecordReads } from "./reducer-readers";
import {
	HOUR,
	type RelayKinds,
	relayKinds,
	relayReads,
	relayReducer,
	relayRules,
	withRelayReducer,
} from "./resume-record-relay-kinds";
import { branchTimeReducer } from "./session-reducers-extension";

const START = Date.parse("2026-12-01T00:00:00.000Z");
/** Kinds no rule is declared for. */
const FREE = relayKinds("relay-free-");
/** Kinds under the relay's and the phase tracker's rules. */
const BOUNDED = relayKinds("relay-");
for (const [name, spec] of relayRules(BOUNDED)) registerCarryRule(name, spec);
const BOUNDED_REDUCER = relayReducer(BOUNDED);
registerSessionReducer(BOUNDED_REDUCER);
registerSessionReducer(branchTimeReducer);
afterAll(() => setSystemTime());

/**
 * The record of `compactionId` plus the entries from its cut on, as a resume reads them, beside the full read; where
 * the compaction holds no record this build reads, the resume reads in full.
 */
function views(session: SessionManager, compactionId: string) {
	const all = session.getEntries();
	const path = session.getBranch();
	const compaction = session.getEntry(compactionId) as CompactionEntry;
	const record = readResumeRecord(compaction, session.getSessionId());
	const cut = compactionKeptStart(path, compaction, path.indexOf(compaction));
	if (!record) return { all, path, record, resumed: all, resumedPath: path, tail: all, tailPath: path };
	const fileCut = all.indexOf(path[cut]!);
	const resumed = [...record.carried.map(item => item.entry), ...all.slice(fileCut)];
	const onPath = new Set([
		...record.carried.filter(item => item.onPath).map(item => item.entry.id),
		...path.slice(cut).map(entry => entry.id),
	]);
	return {
		all,
		path,
		record,
		resumed,
		resumedPath: resumed.filter(entry => onPath.has(entry.id)),
		tail: all.slice(fileCut),
		tailPath: path.slice(cut),
	};
}

/** The readers over the full read and over the resume of `compactionId`, at the current time. */
function readsOf(session: SessionManager, kinds: RelayKinds, compactionId: string) {
	const v = views(session, compactionId);
	const events = v.tailPath.flatMap(entry =>
		entry.type === "custom_message" && entry.customType === kinds.message && typeof entry.details === "object"
			? [String((entry.details as { event_id: string }).event_id)]
			: [],
	);
	const id = session.getSessionId();
	const rules = relayReads(kinds, v.resumed, v.resumedPath, Date.now(), id, events);
	return {
		v,
		full: relayReads(kinds, v.all, v.path, Date.now(), id, events),
		resumed:
			kinds === BOUNDED
				? withRelayReducer(rules, readSessionReducer(BOUNDED_REDUCER, v.tail, v.tailPath, Date.now(), { events }))
				: rules,
	};
}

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

interface CompactionSize {
	hour: number;
	id: string;
	bytes: number | undefined;
	kinds: string;
	/** Where the readers over the resume differ from a full read, as `reader: full | resumed`. */
	differences: string[];
	/** The reducers' reads from the record compared with their readers, and the typed errors among them. */
	reads: number;
	fences: string[];
}

/**
 * The session of the file's header, `hours` long with `framesPerHour` cards an hour, of `kinds`; each compaction's
 * record size, its largest kinds, and where the readers differ right after it.
 */
export function longSession(
	kinds: RelayKinds,
	framesPerHour: number,
	hours: number,
	visit?: (session: SessionManager, compactionId: string, hour: number) => void,
) {
	setSystemTime(new Date(START));
	const session = SessionManager.inMemory();
	const id = session.getSessionId();
	session.appendModelChange("anthropic/claude-opus-4-5");
	session.appendCustomEntry(kinds.managed, { session_id: id });
	session.appendCustomEntry(kinds.roleClaim, { role: "architect", session_id: id, client_instance_id: "p1" });
	const sizes: CompactionSize[] = [];
	let seq = 0;
	let frame = 0;
	for (let hour = 0; hour < hours; hour++) {
		let keep = "";
		for (let minute = 0; minute < 60; minute++) {
			setSystemTime(new Date(START + hour * HOUR + minute * 60_000));
			if ((minute * framesPerHour) % 60 < framesPerHour) {
				const eventId = `evt-${++frame}`;
				const at = Date.now();
				session.appendCustomMessageEntry(
					kinds.message,
					`relay:\n  from: tracker\n  topic: notifications.issue.${frame}\n${"card body text ".repeat(64)}`,
					true,
					{ event_id: eventId, card: true, handOver: false },
				);
				session.appendCustomEntry(kinds.cardDelivered, { event_id: eventId, at });
				session.appendCustomEntry(kinds.replayDelivered, { event_id: eventId, at });
				session.appendCustomEntry(kinds.consumer, {
					session_id: id,
					resume: { stream_id: "stream-1", seq: ++seq },
				});
			}
			if (minute % 15 === 0) {
				const user = session.appendMessage({
					role: "user",
					content: `request ${hour}:${minute} ${"x".repeat(300)}`,
					timestamp: Date.now(),
				});
				if (minute === 45) keep = user;
				session.appendMessage(assistant(`answer ${hour}:${minute} ${"y".repeat(600)}`));
			}
			if (minute === 10) {
				session.appendCustomEntry(kinds.handled, { attempt: 1, message_id: `msg-${hour}` });
				const receipt = { session_id: id, message_id: `cmd-${hour}`, attempt: 1 };
				session.appendCustomEntry(kinds.receipt, {
					...receipt,
					state: "pending",
					body: "/compact",
					confirmed_at_ms: Date.now(),
				});
				session.appendCustomEntry(kinds.receipt, { ...receipt, state: "spent" });
				session.appendCustomEntry(kinds.answers, {
					after: `user\n${Date.now()}`,
					blocks: [`answers ${"z".repeat(2000)}`],
				});
				session.appendCustomEntry(kinds.gate, {
					tool: "tracker",
					toolCallId: `call-${hour}`,
					decision: "allow",
					reviewedText: "r".repeat(3000),
				});
			}
			if (minute === 20 || minute === 50) {
				session.appendCustomEntry(kinds.phaseStall, {
					state: "active",
					count: hour,
					reported: false,
					lastMessage: "m".repeat(300),
				});
			}
			if (minute === 30 && hour % 6 === 0) {
				const topics = Array.from({ length: 5 }, (_, i) => `notifications.issue.${hour + i}.>`);
				session.appendCustomEntry(kinds.consumer, {
					session_id: id,
					resume: { stream_id: "stream-1", seq },
					follows: Object.fromEntries(topics.map(topic => [topic, Date.now()])),
				});
				session.appendCustomEntry(kinds.replayState, { topics });
				session.appendCustomEntry(kinds.replayNotice, {
					id: `notice-${hour}`,
					content: "the stream was recreated",
				});
				if (hour > 0) session.appendCustomEntry(kinds.replayNotice, { id: `notice-${hour - 6}`, handed: true });
				session.appendCustomMessageEntry(kinds.phaseReminder, `You owe work. ${"w".repeat(2000)}`, true);
			}
		}
		if (hour % 4 === 3) {
			setSystemTime(new Date(START + (hour + 1) * HOUR - 1000));
			session.appendMessage(assistant("before compaction"));
			const compactionId = session.appendCompaction(`summary through hour ${hour}`, undefined, keep, 100_000);
			visit?.(session, compactionId, hour + 1);
			const record = (session.getEntry(compactionId) as CompactionEntry).resume;
			const byKind = new Map<string, number>();
			for (const item of record?.carried ?? []) {
				const entry = item.entry;
				const kind = entry.type === "custom" || entry.type === "custom_message" ? entry.customType : entry.type;
				byKind.set(kind, (byKind.get(kind) ?? 0) + Buffer.byteLength(JSON.stringify(item), "utf8"));
			}
			if (record?.ids) byKind.set("(ids)", Buffer.byteLength(JSON.stringify(record.ids), "utf8"));
			const { full, resumed } = readsOf(session, kinds, compactionId);
			const differences = Object.keys(full).flatMap(key => {
				const a = JSON.stringify(full[key as keyof typeof full]);
				const b = JSON.stringify(resumed[key as keyof typeof resumed]);
				return a === b ? [] : [`${key}: ${a.slice(0, 200)} | ${b.slice(0, 200)}`];
			});
			const compared = record
				? compareRecordReads(session, compactionId, `${kinds.message} ${framesPerHour}/h ${hour + 1}h`, {
						extensions: [BRANCH_TIME_CASE],
					})
				: { reads: 0, fences: [] };
			sizes.push({
				hour: hour + 1,
				id: compactionId,
				bytes: record && Buffer.byteLength(JSON.stringify(record), "utf8"),
				kinds: [...byKind]
					.sort((a, b) => b[1] - a[1])
					.slice(0, 6)
					.map(([kind, bytes]) => `${kind}=${bytes}`)
					.join(","),
				differences,
				...compared,
			});
		}
	}
	return { session, sizes };
}

function report(label: string, sizes: CompactionSize[]) {
	const firstOver = sizes.find(size => size.bytes === undefined)?.hour;
	const largest = sizes.reduce<CompactionSize | undefined>(
		(top, size) => (size.bytes !== undefined && size.bytes > (top?.bytes ?? -1) ? size : top),
		undefined,
	);
	console.log(`${label}: largest record ${largest?.bytes} bytes (${largest?.hour}h), by kind: ${largest?.kinds}`);
	console.log(
		`${label}: record bytes by hour ${sizes.map(size => `${size.hour}h=${size.bytes ?? "none"}`).join(" ")}; ` +
			`first compaction without a record: ${firstOver === undefined ? "never" : `${firstOver}h`}`,
	);
	const fences = new Map<string, number>();
	for (const fence of sizes.flatMap(size => size.fences)) fences.set(fence, (fences.get(fence) ?? 0) + 1);
	console.log(
		`${label}: reducer reads compared at ${sizes.filter(size => size.bytes !== undefined).length} records: ` +
			`${sizes.reduce((total, size) => total + size.reads, 0)}, typed errors ${JSON.stringify(Object.fromEntries(fences))}`,
	);
	return firstOver;
}

describe("a long role session's record, with no rule declared for its extensions' kinds", () => {
	it("gives the extensions' readers a full read's answers", () => {
		const { sizes } = longSession(FREE, 4, 8);
		expect(sizes.every(size => size.bytes !== undefined)).toBe(true);
		expect(sizes.flatMap(size => size.differences)).toEqual([]);
	});

	for (const framesPerHour of [2, 6, 12]) {
		it(`at ${framesPerHour} cards an hour over 5 days, past the cap leaves the record out with a warning naming the kinds, and the resume reads in full`, () => {
			const warn = spyOn(logger, "warn");
			try {
				const { sizes } = longSession(FREE, framesPerHour, 120);
				report(`no rules, ${framesPerHour}/h`, sizes);
				const leftOut = sizes.filter(size => size.bytes === undefined);
				expect(leftOut.length).toBeGreaterThan(0);
				const warnings = warn.mock.calls.filter(([message]) =>
					String(message).startsWith("Compaction written without its resume record"),
				);
				expect(warnings.length).toBe(leftOut.length);
				for (const [, meta] of warnings) {
					const named = (meta as { kinds: string[] }).kinds;
					expect(named.length).toBeGreaterThan(0);
					expect(named.some(kind => kind.includes(FREE.message) || kind.includes(FREE.gate))).toBe(true);
				}
				// Each resume, from a record or in full where there is none, gives the readers a full read's answers.
				expect(sizes.flatMap(size => size.differences)).toEqual([]);
			} finally {
				warn.mockRestore();
			}
		}, 900_000);
	}
});

describe("a long role session's record, under the extensions' declared rules", () => {
	it("gives the consumer state's follows of a full read through a per-session key on resume and follows", () => {
		const { session, sizes } = longSession(BOUNDED, 4, 8);
		for (const size of sizes) {
			const { full, resumed } = readsOf(session, BOUNDED, size.id);
			expect(resumed.consumer).toEqual(full.consumer);
		}
		expect(sizes.flatMap(size => size.differences)).toEqual([]);
	});

	for (const framesPerHour of [2, 6, 12]) {
		it(`stays under the cap at every compaction over 10 days at ${framesPerHour} cards an hour, with a full read's answers`, () => {
			const { sizes } = longSession(BOUNDED, framesPerHour, 240);
			expect(report(`declared rules, ${framesPerHour}/h`, sizes)).toBeUndefined();
			for (const size of sizes) expect(size.bytes!).toBeLessThan(RESUME_RECORD_MAX_BYTES);
			expect(sizes.flatMap(size => size.differences)).toEqual([]);
		}, 900_000);
	}

	it("keeps the cap at 256 KiB", () => {
		expect(RESUME_RECORD_MAX_BYTES).toBe(262_144);
	});
});
