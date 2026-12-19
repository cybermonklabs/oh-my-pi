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
 * 1,000 and a wider window, and holds each record's growth to the figures resume-record.ts states. It runs in every
 * memory mode (memory off; Hindsight `full-session`, `last-turn` and `append`; Mnemopi), each session written with the
 * records that mode's retains write at its default cadence: the memory transcript's state stays within its stated
 * spread whatever the window and the entries before the cut. A Hindsight `append` session of one user turn followed by
 * 1,000 and by 10,000 entries, every turn retained with no overlap, is held to the same figures. In `append` mode a
 * session with 20 MB of tool results before the cut keeps its record, within the cap and the memory range limit.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendDocumentId,
	persistAppendClaim,
	persistAppendMarker,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import {
	MEMORY_TRANSCRIPT_RANGE_GAP,
	MEMORY_TRANSCRIPT_RANGE_LIMIT,
	MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE,
	type MemoryTranscriptState,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { persistRetainedThrough, toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { cfgHindsightRetainEveryNTurns } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgMnemopiRetainEveryNTurns } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	RESUME_RECORD_MAX_BYTES,
	RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
	RESUME_RECORD_PRE_CUT_ENTRY_BYTES,
	readResumeRecord,
	recordWithinCap,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { coalesceStoredSessionLines } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	decodeReducerState,
	readSessionReducer,
	registerSessionReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type PackedOriginBuckets,
	USAGE_EVICTED_STORED_MAX_BYTES,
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

	it("marks a compaction whose record passes it, and builds no record past it at two later compactions", () => {
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		const turns = (round: number) => {
			for (let index = 0; index < 20; index++) {
				// Unruled entries are copied wherever they lie: 20 of them pass the cap.
				s.appendCustomEntry("rv3.unruled-pad", { pad: `${round}/${index} `.padEnd(14_000, "p") });
				s.appendMessage({ role: "user", content: `request ${round}/${index}`, timestamp: START });
				s.appendMessage(assistant(`reply ${round}/${index}`));
			}
			return s.appendMessage({ role: "user", content: `kept ${round}`, timestamp: START });
		};
		const step = usageReducer.step;
		let folded = 0;
		const steps = spyOn(usageReducer, "step").mockImplementation((state, entry, context) => {
			folded++;
			step(state, entry, context);
		});
		try {
			const builds: { compaction: CompactionEntry; folded: number }[] = [];
			for (const round of [1, 2, 3]) {
				const kept = turns(round);
				folded = 0;
				const id = s.appendCompaction(`c${round}`, undefined, kept, 1);
				builds.push({ compaction: s.getEntry(id) as CompactionEntry, folded });
			}
			const [first] = builds;
			for (const { compaction, folded } of builds) {
				expect(readResumeRecord(compaction)).toBeUndefined();
				expect(compaction.resumeLeftOut).toEqual({
					reason: "size",
					sessionId: s.getSessionId(),
					rules: first!.compaction.resumeLeftOut!.rules,
					reducers: first!.compaction.resumeLeftOut!.reducers,
					host: first!.compaction.resumeLeftOut!.host,
					cause: "copies",
					compactionId: first!.compaction.id,
				});
				// The first build folds no reducer once its copies pass the cap; the later two build nothing.
				expect(folded).toBe(0);
			}
			expect(capWarnings().map(([message]) => message)).toEqual([
				"Compaction written without its resume record: the record passes its size cap",
				"Compaction written without its resume record: an earlier compaction's record passed its size cap",
				"Compaction written without its resume record: an earlier compaction's record passed its size cap",
			]);
			const [details] = capWarnings().map(([, detail]) => detail as { bytes: number; kinds: string[] });
			// Past the cap the build copies nothing more and sums the stored size of every copy left in the span.
			const pads = s
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "rv3.unruled-pad")
				.slice(0, 20);
			const padBytes = pads.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
			expect(details!.bytes).toBeGreaterThan(RESUME_RECORD_MAX_BYTES);
			expect(Math.abs(details!.bytes - padBytes)).toBeLessThanOrEqual(pads.length);
			expect(details!.kinds[0]).toStartWith("custom:rv3.unruled-pad (");
		} finally {
			steps.mockRestore();
		}
	});
});

describe("the record's growth with the entries before its cut and with its window", () => {
	/** The last turns before the cut: the window of the default memory settings (3 retain turns, 2 overlap, 1 more). */
	const LAST_TURNS = 6;
	/**
	 * The memory modes the case runs in, each with the default settings but for its backend and retain mode, and a
	 * Mnemopi session whose retains never ran (no cursor, as with `mnemopi.autoRetain` off).
	 */
	const MODES = [
		"memory-off",
		"hindsight-full-session",
		"hindsight-last-turn",
		"hindsight-append",
		"mnemopi",
		"mnemopi-unretained",
	] as const;
	type Mode = (typeof MODES)[number];
	/** The scope the Hindsight records name: a state's for bank `bank` on the default server. */
	const HINDSIGHT_SCOPE = JSON.stringify(["hindsight", "http://localhost:8888", "bank", []]);
	/** The scope a Mnemopi retain cursor names. */
	const MNEMOPI_SCOPE = JSON.stringify(["mnemopi", "memory.db", "bank"]);

	let settingsDir: TempDir | undefined;
	afterEach(() => {
		resetSettingsForTest();
		settingsDir?.removeSync();
		settingsDir = undefined;
	});

	/** This thread's settings for `mode`, the same for every session of a case; none for memory off. */
	async function initMode(mode: Mode): Promise<void> {
		resetSettingsForTest();
		if (mode === "memory-off") return;
		settingsDir = TempDir.createSync("@omp-record-growth-settings-");
		await Settings.init({
			agentDir: settingsDir.path(),
			inMemory: true,
			overrides: mode.startsWith("mnemopi")
				? { "memory.backend": "mnemopi" }
				: { "memory.backend": "hindsight", "hindsight.retainMode": mode.slice("hindsight-".length) },
		});
	}

	/**
	 * What `mode`'s retains write into the session: every `cadence` user turns, its default, `entries` records. An
	 * `append` retain writes its claim and, once the bank answers, its marker; a `last-turn` retain its marker; a
	 * Mnemopi retain its cursor. A `full-session` retain writes none.
	 */
	function retainsOf(mode: Mode): { cadence: number; entries: number } | undefined {
		if (mode === "hindsight-append") return { cadence: cfgHindsightRetainEveryNTurns.default, entries: 2 };
		if (mode === "hindsight-last-turn") return { cadence: cfgHindsightRetainEveryNTurns.default, entries: 1 };
		if (mode === "mnemopi") return { cadence: cfgMnemopiRetainEveryNTurns.default, entries: 1 };
		return undefined;
	}

	interface Generated {
		/** The record the compaction's stored line holds, if any. */
		record: ResumeRecord | undefined;
		/** Characters of tool-result text before the cut. */
		toolResultChars: number;
	}

	/**
	 * A session written through `SessionManager` on file storage under `mode`'s settings, so its window items carry their
	 * stored line ranges as a production record's do, and the record its compaction stores, read back from the
	 * compaction's stored line. `beforeCut` entries come before the kept request the compaction keeps from: a model
	 * change, a few request/reply entries that make the count exact, filler turns (a request, a reply with one tool
	 * call, its result of `resultChars` characters, and a reply; each reply with usage, as a model's reply has), then
	 * {@link LAST_TURNS} last turns, each a request, `toolCalls` tool calls with their results, and a reply. After every
	 * `cadence`-th turn, counted back from the last one so that every size ends the same way, come the records `mode`'s
	 * retains write ({@link retainsOf}).
	 */
	async function generatedSession(
		mode: Mode,
		beforeCut: number,
		toolCalls: number,
		resultChars = 9,
	): Promise<Generated> {
		using dir = TempDir.createSync("@omp-record-growth-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			manager.appendModelChange("anthropic/claude-opus-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const retains = retainsOf(mode);
			const lastTurnEntries = 2 + 2 * toolCalls;
			const entriesOf = (fillerTurns: number) => {
				const turns = fillerTurns + LAST_TURNS;
				const retained = retains ? Math.floor((turns - 1) / retains.cadence) + 1 : 0;
				return 1 + 4 * fillerTurns + LAST_TURNS * lastTurnEntries + retained * (retains?.entries ?? 0);
			};
			let fillerTurns = 0;
			while (entriesOf(fillerTurns + 1) <= beforeCut) fillerTurns++;
			const turns = fillerTurns + LAST_TURNS;
			let userTurns = 0;
			let toolResultChars = 0;
			const request = (content: string) => {
				userTurns++;
				return manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			};
			const calling = (text: string): string => {
				// An Anthropic-shaped tool call id.
				const id = `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
				const reply: AssistantMessage = {
					...assistant(text),
					content: [
						{ type: "text", text },
						{ type: "toolCall", id, name: "read", arguments: { path: "notes.md" } },
					],
					stopReason: "toolUse",
				};
				manager.appendMessage(reply);
				return id;
			};
			const result = (id: string, text: string) => {
				toolResultChars += text.length;
				manager.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text", text }],
					isError: false,
					timestamp: Date.now(),
				});
			};
			for (let n = 0; n < beforeCut - entriesOf(fillerTurns); n++) {
				if (n % 2 === 0) request(`request ${n}`);
				else manager.appendMessage(assistant(`reply ${n}`));
			}
			const document = appendDocumentId(manager.getSessionId(), HINDSIGHT_SCOPE);
			let firstUser: string | undefined;
			for (let turn = 1; turn <= turns; turn++) {
				const last = turn - fillerTurns - 1;
				const user = request(last < 0 ? `filler request ${turn}` : `last request ${last}`);
				firstUser ??= user;
				if (last < 0) {
					const id = calling(`calling ${turn}`);
					result(id, resultChars === 9 ? "the notes" : `notes ${turn} `.padEnd(resultChars, "n"));
				} else {
					for (let call = 0; call < toolCalls; call++) result(calling(`calling ${call}`), "the notes");
				}
				const answer = manager.appendMessage(assistant(last < 0 ? `filler reply ${turn}` : `last reply ${last}`));
				if (!retains || (turns - turn) % retains.cadence !== 0) continue;
				if (mode === "hindsight-append") {
					const operation = crypto.randomUUID();
					persistAppendClaim(manager, {
						version: 1,
						scopeCodes: toCodes(HINDSIGHT_SCOPE),
						documentCodes: toCodes(document),
						operationCodes: toCodes(operation),
						lastEntryCodes: toCodes(answer),
						firstEntryCodes: toCodes(firstUser),
						replace: false,
						parts: [`turns through ${turn}`],
						sourceTime: Date.now(),
						sessionIdCodes: toCodes(manager.getSessionId()),
						metadata: {},
						entities: [],
					});
					persistAppendMarker(manager, {
						version: 1,
						scopeCodes: toCodes(HINDSIGHT_SCOPE),
						documentCodes: toCodes(document),
						lastEntryCodes: toCodes(answer),
						lastOperationCodes: toCodes(operation),
						openOperationCodes: [],
						replaceNext: false,
						refused: false,
					});
				} else if (mode === "hindsight-last-turn") {
					persistRetainedThrough(manager, HINDSIGHT_SCOPE, answer, Date.now());
				} else {
					manager.appendCustomEntry(MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE, { scope: MNEMOPI_SCOPE, userTurns });
				}
				firstUser = undefined;
			}
			// Every line is written, so the record's window items carry their stored ranges.
			await manager.flush();
			const kept = request("kept");
			const compactionId = manager.appendCompaction("summary", undefined, kept, 10);
			await manager.flush();
			const stored = (await Bun.file(file).text())
				.split("\n")
				.filter(text => text.includes(compactionId))
				.map(text => JSON.parse(text) as { type?: string; id?: string })
				.find((entry): entry is CompactionEntry => entry.type === "compaction" && entry.id === compactionId);
			return { record: stored?.resume, toolResultChars };
		} finally {
			await manager.close();
		}
	}

	async function generatedRecord(mode: Mode, beforeCut: number, toolCalls: number): Promise<ResumeRecord> {
		const { record } = await generatedSession(mode, beforeCut, toolCalls);
		if (!record) throw new Error(`Expected the ${mode} compaction of ${beforeCut} entries to carry its record`);
		return record;
	}

	/**
	 * What the case bounds of `record`, printed as one `RECORD_GROWTH` line as the measurement probe prints it: its
	 * counts, its bytes, `core.memory-transcript`'s and `core.turn-persistence`'s stored bytes, and `core.usage`'s origins
	 * with its stored bytes.
	 */
	function partsOf(mode: Mode, point: string, record: ResumeRecord) {
		const states: Record<string, { raw: number; stored: number }> = {};
		for (const [id, stored] of Object.entries(record.reducers.states)) {
			const raw = Bun.zstdDecompressSync(Buffer.from(stored, "base64")).byteLength;
			states[id] = { raw, stored: Buffer.byteLength(stored, "utf8") };
		}
		const { journal } = decodeReducerState(record.reducers, memoryTranscriptReducer.id) as { journal: unknown[] };
		const { origins: packed } = decodeReducerState(record.reducers, usageReducer.id) as {
			origins: PackedOriginBuckets;
		};
		const origins =
			Object.keys(unpackOrigins(packed.older) ?? {}).length + Object.keys(unpackOrigins(packed.newer) ?? {}).length;
		const parts = {
			series: "generated",
			mode,
			point,
			entriesBeforeCut: record.entryCount,
			windowEntries: journal.length,
			recordBytes: writerBytes(record),
			idSet: { count: record.ids?.count ?? 0, bytes: record.ids ? writerBytes(record.ids) : 0 },
			states,
			usageOrigins: { count: origins, bytes: writerBytes(packed) },
		};
		console.log(`RECORD_GROWTH ${JSON.stringify(parts)}`);
		return {
			...parts,
			memory: states[memoryTranscriptReducer.id]!.stored,
			filters: states[turnPersistenceReducer.id]!.stored,
			usage: { origins, stored: states[usageReducer.id]!.stored },
		};
	}

	for (const mode of MODES) {
		it(`${mode}: keeps its growth within the stated figures, under a quarter of its cap at 10,000 entries`, async () => {
			// The clock moves, as a real session's does: an earlier case of this file left it fixed.
			setSystemTime();
			await initMode(mode);
			const at100 = partsOf(mode, "pre-cut-100", await generatedRecord(mode, 100, 0));
			const at1000 = partsOf(mode, "pre-cut-1000", await generatedRecord(mode, 1_000, 0));
			const at10000 = partsOf(mode, "pre-cut-10000", await generatedRecord(mode, 10_000, 0));
			const wider = partsOf(mode, "window-tool-calls-4", await generatedRecord(mode, 1_000, 4));
			// The curve of record bytes against entries before the cut, one line a mode.
			console.log(
				`RECORD_GROWTH_CURVE ${JSON.stringify({
					mode,
					capBytes: RESUME_RECORD_MAX_BYTES,
					points: [at100, at1000, at10000].map(point => ({
						entriesBeforeCut: point.entriesBeforeCut,
						recordBytes: point.recordBytes,
					})),
				})}`,
			);
			// The last pair varies the window with the entries before the cut fixed. The memory transcript's state keeps
			// no frame of a window's entries, so neither the window nor the entries before the cut change its journal,
			// and its stored bytes stay within their stated spread. The id set and the turn-persistence filters fill
			// with the same count of entries either way, but each session has entry ids of its own, so their
			// compressed bytes differ by what those ids hash to, not by the window.
			expect(wider.entriesBeforeCut).toBe(at1000.entriesBeforeCut);
			expect(wider.idSet.count).toBe(at1000.idSet.count);
			for (const point of [at100, at10000, wider]) {
				expect(point.windowEntries).toBe(at1000.windowEntries);
				expect(Math.abs(point.memory - at1000.memory)).toBeLessThanOrEqual(
					RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
				);
			}
			// The turn-persistence filters are one fixed allowance, within their stated maximum at every size.
			for (const point of [at100, at1000, at10000, wider]) {
				expect(point.filters).toBeLessThanOrEqual(TURN_PERSISTENCE_STORED_MAX_BYTES);
			}
			expect(wider.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
				RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES +
					(wider.filters - at1000.filters) +
					Math.max(0, wider.idSet.bytes - at1000.idSet.bytes) +
					Math.max(0, wider.usage.stored - at1000.usage.stored),
			);
			expect(at10000.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
				RESUME_RECORD_PRE_CUT_ENTRY_BYTES * (at10000.entriesBeforeCut - at1000.entriesBeforeCut) +
					TURN_PERSISTENCE_STORED_MAX_BYTES +
					RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
			);
			// `core.usage` keeps the origins of its newest two buckets, each in at most the bytes session-usage.ts states,
			// and a filter of the older ones, a fixed allowance it states.
			expect(at10000.usage.stored - at1000.usage.stored).toBeLessThanOrEqual(
				USAGE_ORIGIN_STORED_BYTES * (at10000.usage.origins - at1000.usage.origins) + USAGE_EVICTED_STORED_MAX_BYTES,
			);
			// Room for long sessions: a record past its cap means a full open on every resume.
			expect(at10000.recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 4);
		}, 600_000);
	}

	/**
	 * A Hindsight `append` session as a long-running role writes one: one user turn, whose append (its claim, and a
	 * marker with the document's entity union) left the scope's position at its reply, then `entries` entries of tool
	 * calls, their results and replies with no user turn among them, and a compaction that keeps from the next user
	 * turn. The record the compaction's stored line holds.
	 */
	async function stretchRecord(entries: number): Promise<ResumeRecord> {
		using dir = TempDir.createSync("@omp-record-stretch-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			manager.appendModelChange("anthropic/claude-opus-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const first = manager.appendMessage({ role: "user", content: "the one request", timestamp: Date.now() });
			const answer = manager.appendMessage(assistant("the first reply"));
			const common = {
				version: 1 as const,
				scopeCodes: toCodes(HINDSIGHT_SCOPE),
				documentCodes: toCodes(appendDocumentId(manager.getSessionId(), HINDSIGHT_SCOPE)),
				lastEntryCodes: toCodes(answer),
			};
			const operation = crypto.randomUUID();
			persistAppendClaim(manager, {
				...common,
				operationCodes: toCodes(operation),
				firstEntryCodes: toCodes(first),
				replace: true,
				parts: ["the first turn"],
				sourceTime: Date.now(),
				sessionIdCodes: toCodes(manager.getSessionId()),
				metadata: {},
				entities: [],
			});
			persistAppendMarker(manager, {
				...common,
				lastOperationCodes: toCodes(operation),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
				entities: [],
				entityClaims: 1,
			});
			for (let call = 0; 3 * (call + 1) <= entries; call++) {
				const id = `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
				manager.appendMessage({
					...assistant(`calling ${call}`),
					content: [
						{ type: "text", text: `calling ${call}` },
						{ type: "toolCall", id, name: "read", arguments: { path: "notes.md" } },
					],
					stopReason: "toolUse",
				});
				manager.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text", text: "the notes" }],
					isError: false,
					timestamp: Date.now(),
				});
				manager.appendMessage(assistant(`reply ${call}`));
			}
			await manager.flush();
			const kept = manager.appendMessage({ role: "user", content: "the next request", timestamp: Date.now() });
			const compactionId = manager.appendCompaction("summary", undefined, kept, 10);
			await manager.flush();
			const stored = (await Bun.file(file).text())
				.split("\n")
				.filter(text => text.includes(compactionId))
				.map(text => JSON.parse(text) as { type?: string; id?: string })
				.find((entry): entry is CompactionEntry => entry.type === "compaction" && entry.id === compactionId);
			if (!stored?.resume) throw new Error(`Expected the compaction after ${entries} entries to carry its record`);
			return stored.resume;
		} finally {
			await manager.close();
		}
	}

	it("hindsight-append, every user turn and no overlap: one user turn followed by 1,000 and by 10,000 entries keeps its growth within the stated figures", async () => {
		setSystemTime();
		resetSettingsForTest();
		settingsDir = TempDir.createSync("@omp-record-growth-settings-");
		await Settings.init({
			agentDir: settingsDir.path(),
			inMemory: true,
			overrides: {
				"memory.backend": "hindsight",
				"hindsight.retainMode": "append",
				"hindsight.retainEveryNTurns": 1,
				"hindsight.retainOverlapTurns": 0,
			},
		});
		const at1000 = partsOf("hindsight-append", "stretch-1000", await stretchRecord(1_000));
		const at10000 = partsOf("hindsight-append", "stretch-10000", await stretchRecord(10_000));
		// The stretch since the scope's position is a stored position, not frames: the memory transcript's state stays
		// within its spread, and the record within the per-entry figure of the other states.
		expect(Math.abs(at10000.memory - at1000.memory)).toBeLessThanOrEqual(
			RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
		);
		expect(at10000.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
			RESUME_RECORD_PRE_CUT_ENTRY_BYTES * (at10000.entriesBeforeCut - at1000.entriesBeforeCut) +
				TURN_PERSISTENCE_STORED_MAX_BYTES +
				RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
		);
		expect(at10000.recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 4);
	}, 600_000);

	it("hindsight-append: a session with 20 MB of tool results before the cut keeps its record, within its cap and the memory range limit", async () => {
		setSystemTime();
		await initMode("hindsight-append");
		const warn = spyOn(logger, "warn");
		try {
			const { record, toolResultChars } = await generatedSession("hindsight-append", 2_000, 0, 50_000);
			expect(toolResultChars).toBeGreaterThan(20_000_000);
			expect(warn.mock.calls.filter(([message]) => String(message).startsWith("Compaction"))).toEqual([]);
			expect(record).toBeDefined();
			expect(recordWithinCap(record!)).toBe(record);
			const state = decodeReducerState(record!.reducers, memoryTranscriptReducer.id) as MemoryTranscriptState;
			// The lines a read takes by id (pending records and entity unions, with their digests, and the patches that
			// name them) fit one read; every other item is a position a stream starts at.
			const read = Object.entries(state.items).filter(
				([id, item]) => item.digest !== undefined || state.mutations.some(mutation => mutation.id === id),
			);
			const plan = coalesceStoredSessionLines(
				read.map(([, item]) => item.line!),
				MEMORY_TRANSCRIPT_RANGE_GAP,
			);
			console.log(
				`APPEND_20MB ${JSON.stringify({
					toolResultChars,
					recordBytes: writerBytes(record),
					rangeBytes: plan.bytes,
					items: Object.keys(state.items).length,
				})}`,
			);
			expect(plan.bytes).toBeLessThanOrEqual(MEMORY_TRANSCRIPT_RANGE_LIMIT);
		} finally {
			warn.mockRestore();
		}
	}, 600_000);
});
