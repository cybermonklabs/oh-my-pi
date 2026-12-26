/**
 * The one line the parent process logs when a subagent's run ends on an error.
 *
 * A run that dies leaves its caller a failed result, which the parent model reads; the parent's log
 * held nothing that named it. On 2026-12-25 a subagent's first transcript write failed inside
 * `SessionManager.open` (PostgreSQL 25P03, an idle-in-transaction timeout): the run ended with exit
 * 1, no final message and no transcript row, and the day's log held 628 "Session persistence error."
 * lines carrying that error and exactly one line anywhere naming both a subagent and it. A lead
 * reading the log could not tell a death from an agent that had simply gone quiet.
 *
 * One line per run end the parent observes, at `error`, with what a lead needs to act: which
 * subagent died (its registry id, the `agent://` id, and its agent), where in the run's life the
 * failure came from, where its transcript is or would have been, what the store holds of that
 * transcript, the error's class and message, and how long the run lasted. A run whose worker named
 * its death and then died before its reply landed is named once WHEN THE LOG STILL HOLDS THAT
 * LINE: main writes the worker's forwarded records, and before its own worker-loss line it reads
 * the log for this launch's record. "Named" is that read finding it — never that a sink was
 * called, never that the write reported success — so a record the log does not hold, for any of
 * the reasons {@link watchSubagentRunDeath} lists, leaves a second line for the same launch.
 * Count launches, not lines.
 *
 * A run that ended without ever submitting its result is a death of a different kind, and carries
 * `missingYield`: the child went quiet, which is the very thing this line exists to tell apart, so
 * the same search finds it and the field splits it out.
 *
 * Not a death, and never logged: a run that ended normally, one its caller cancelled, one its
 * request budget stopped, and a launch refused because another agent holds the id (such a launch
 * writes nothing keyed by that id). One exception: a run whose caller already has its result and
 * whose deferred cleanup then fails to release its id is named. It carries `stage: "teardown"` with
 * `callerHeldResult: true`, while a cleanup failure that reached the caller in place of its result
 * carries the same stage with `callerHeldResult: false`.
 *
 * COUNT LAUNCHES, NOT LINES. One lost run can write more than one line: a drive that failed and a
 * teardown that then failed are two facts about one launch, and nothing suppresses the second,
 * because a line that could not be written must never silence the next one. Group by `launch`
 * (with `id`, which is what a reader recognises), and count a launch as a run the parent lost
 * unless every line it wrote carries `callerHeldResult: true`. Every line carries a `launch`,
 * whichever route the run took.
 */
import * as fs from "node:fs";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";
import type { SessionPersistenceView } from "../session/session-manager";

/** The message every death line carries, so one search finds every death. */
export const SUBAGENT_RUN_DEATH_MESSAGE = "Subagent run ended on an error";

/**
 * Where in a run's life its failure came from. Always set, and the field to split the populations
 * by: `drive` holds the failures a provider reported as text, which carry no {@link
 * SubagentRunDeath.errorClass} because they never were an object here.
 */
export type SubagentRunDeathStage = "setup" | "drive" | "teardown" | "worker-lost";

/** What one death line says, apart from its stage and the fields that stage decides. */
interface SubagentRunDeathCommon {
	/** The subagent's registry id: the `agent://<id>` a lead reads it by. */
	id: string;
	/** The agent definition's name. */
	agent: string;
	/** The id of the session the run opened; unset when it opened none. */
	sessionId?: string;
	/** The transcript the run opened, else the one it had planned to open. */
	sessionFile?: string;
	/**
	 * What the store holds of that transcript when the run ended: `absent` when the store itself
	 * says the key is empty, `unknown` when nothing could ask it or its answer would be a guess (the
	 * session is gone, the store defers its writes, another thread wrote it). Never inferred.
	 */
	transcript: SessionPersistenceView;
	/** The error's class, when the error arrived as an object; a provider reports its text alone. */
	errorClass?: string;
	/** The error's message. */
	error: string;
	/**
	 * The launch this death belongs to: the token the thread that placed the run minted, which its
	 * worker carries back in this record, else one the run minted for itself. Group a launch's
	 * lines by it — one launch can write more than one — and tell it from another launch of the
	 * same id running beside it.
	 */
	launch?: string;
	/** How long the run lasted, in ms. */
	durationMs: number;
}

/**
 * What one death line says. Discriminated on `stage` so the fields a stage owns cannot be set on a
 * line of another stage, nor left off a line that needs them: a `teardown` line must carry
 * `callerHeldResult` and only a `setup`/`drive` line may carry `missingYield`. The invariant is the
 * type's, so a direct caller of {@link logSubagentRunDeath} from anywhere, not only the executor's
 * reporter, is held to it. `drive` is where a provider's text-only failure lands, which carries no
 * {@link SubagentRunDeath.errorClass}.
 */
export type SubagentRunDeath = SubagentRunDeathCommon &
	(
		| {
				stage: "setup" | "drive";
				/**
				 * Set when the run ended because it never submitted its result, not because something
				 * broke: the child went quiet and its reminders ran out. A lead splits that population
				 * out by this field, and the same search still finds both.
				 */
				missingYield?: "initial" | "wake";
				callerHeldResult?: never;
		  }
		| {
				stage: "teardown";
				missingYield?: never;
				/**
				 * Whether this run's caller already held its result when the end failed: `false` is a run
				 * whose caller got this error in place of its result, `true` a run whose caller already had
				 * its result and whose deferred cleanup then failed. It witnesses what the caller held at
				 * that moment, nothing about the run's own outcome, and it is what tells the two apart.
				 */
				callerHeldResult: boolean;
		  }
		| { stage: "worker-lost"; missingYield?: never; callerHeldResult?: never }
	);

/**
 * The class of a thrown value, as its stack names it; `undefined` when there is nothing to name, or
 * when the value cannot say. Total by design: describing a failure may never replace it.
 */
export function errorClassOf(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	try {
		if (!(value instanceof Error)) return typeof value;
		// What the value answers, not what its type promises: a `name` that is not a string would
		// reach the log file as it is and fail the record's serialization there, losing the line.
		const name: unknown = value.name;
		if (typeof name === "string") return name;
	} catch {
		// The value refuses the question; the line says nothing about its class instead.
	}
	return undefined;
}

/**
 * A thrown value's message, for a log line about it: its own `message` when it is an `Error`, else
 * `fallback` when the caller has the failure's text from elsewhere (a provider reports one without
 * an object), else the value as a string.
 *
 * Total, like {@link errorClassOf}, and the only reader of a thrown value this module offers, so no
 * caller has to ask `instanceof` itself. A value that refuses the question — a proxy whose
 * `getPrototypeOf` throws, a `message` or `toString` that throws — and one that answers with
 * something other than a string both read as the fallback, and a `fallback` that is itself not a
 * string is no better than none: it is usually built from the same value. Code reporting a failure
 * must never throw one of its own in its place, and must never lose the line it was writing: a
 * non-string in the record fails the file transport's serialization, and the line reaches no disk.
 */
export function errorTextOf(value: unknown, fallback?: string): string {
	// The caller's fallback is typed a string and may not be one: it is often built from the same
	// thrown value (`err.stack || err.message`), so it carries whatever that value answered.
	const text = typeof fallback === "string" ? fallback : undefined;
	try {
		if (value instanceof Error) {
			// A `message` that is not a string is no message: taken as it is, it would reach the log
			// file and fail the record's serialization there, which loses the whole line.
			const message: unknown = value.message;
			if (typeof message === "string") return message;
		} else if (text !== undefined) {
			return text;
		} else {
			const printed: unknown = String(value);
			if (typeof printed === "string") return printed;
		}
	} catch {
		// The value refuses the question; the fallback below says so.
	}
	return text ?? `an unprintable ${typeof value}`;
}

/**
 * One launch being watched: the subagent it placed, and nothing else. No verdict is kept — a
 * verdict is about the moment it was taken, and the log can be moved out from under one — and no
 * identity is taken from a record either. Which subagent this launch is for is known when the
 * launch opens, and a record that arrives later may not change it: a replay forwarded under
 * another id, carrying this launch's token, would otherwise redirect the read and answer for a
 * death that is not this run's.
 */
interface OpenLaunch {
	readonly token: string;
	readonly subagent: string;
}

const openLaunches = new Map<string, OpenLaunch>();

/**
 * A token for a launch nothing watches: a run that reached its executor directly, with no thread
 * placing it. Every death line carries a launch token, so a counter can group a launch's lines
 * whatever route the run took.
 */
export function newSubagentLaunchToken(): string {
	return Snowflake.next();
}

/**
 * How much of the active log's tail is read back for a launch's line. The line is usually a few
 * hundred bytes, but it carries the failure's own text, which has no bound — a thrown stack can
 * run to hundreds of kilobytes — and this process may write more records between the death and
 * the question. Either way the consequence is the same and it is the safe one: a line that does
 * not fall inside the tail reads as "not there", the launch stays unnamed, and the loss path
 * writes a second line for the same launch. That is why a reader groups by `launch` (see this
 * module's header) rather than counting lines; a duplicate from this bound is the bound working.
 */
const READ_BACK_BYTES = 256 * 1024;

/**
 * `O_NONBLOCK` where the platform has it, and nothing where it does not (Windows defines no such
 * flag). The read below carries it because opening a FIFO for reading BLOCKS until a writer
 * arrives, and a same-user sibling can put a FIFO under the active log name — this module's
 * whole subject is that name being re-pointed. On a regular file the flag has no effect on
 * Linux, so the descriptor the type check accepts is the one the read then uses, with no second
 * open for the name to move between.
 */
// `@types/node` declares every POSIX flag unconditionally; Windows's `fs.constants` has no
// `O_NONBLOCK` at runtime, so it is read through a type that lets it be absent.
const platformFlags: { O_NONBLOCK?: number } = fs.constants;
const O_NONBLOCK: number = platformFlags.O_NONBLOCK ?? 0;

/**
 * Whether the log file a reader opens holds a death line for `token` NOW. Read, never assumed: a
 * `LogFileWrite` of `"written"` says the record was appended to the descriptor the active
 * pathname named around the write, and that is not the same fact — another process can re-point
 * that name before the write, after it, or between the two readings that compare them, leaving
 * the record whole in a file nothing will open again. The property cannot be established inside
 * the sink, so the one consumer whose next step turns on it establishes it itself.
 *
 * PARSED, NOT MATCHED, and bound to the file the name holds. A log is JSONL, so a token can
 * appear in a line that is not a death record at all (another record quoting it, a nested field
 * of that name) and in a record a torn write left unparseable — which is exactly what the
 * failures this line exists for leave behind. So each line is parsed, and only a line that is
 * itself a death record whose own `launch` EQUALS the token counts. And the bytes are tied to
 * the file they came from: the name can be re-pointed between the open and here, so the inode
 * read is compared with the one the name holds afterwards, and bytes from a file the name has
 * let go of prove nothing.
 *
 * Every uncertainty reads as "not there". An unreadable log, a name that moved, a line that
 * will not parse: each is a case where the run must be named again rather than counted as named.
 */
function launchIsInTheLog(token: string, subagent: string): boolean {
	const file = logger.activeLogPath();
	if (file === undefined) return false;
	let handle: number | undefined;
	try {
		handle = fs.openSync(file, fs.constants.O_RDONLY | O_NONBLOCK);
		const opened = fs.fstatSync(handle);
		// What the name holds is a question about the descriptor in hand, never about the name:
		// a `stat` of the name before the open carries the very race this module exists for. A
		// log a reader opens is a regular file, so anything else holds no line of this launch.
		//
		// NO ROW HERE CAN FAIL ON THIS LINE, and it is kept anyway. The FIFO the rows use reports
		// `fstat().size` 0, so the tail arithmetic below computes a window of nothing and the read
		// returns nothing: the ANSWER is `false` with this line or without it. Size is not the
		// type and does not stand in for it either way. A `/proc` file reports 0 and is a REGULAR
		// file, which this line does not refuse — it reads as nothing because of its size, not
		// because of the check. A directory reports a non-zero size, and that is the one
		// observable where the line differs and no row asserts it: without the line the read goes
		// on to `readSync` and takes an `EISDIR` into the outer catch, one content read where the
		// line makes zero. A row counting content reads could defend the line; none does today.
		// It is kept as the statement of what the descriptor may be, and it becomes load-bearing
		// the moment the tail arithmetic or the read strategy changes.
		if (!opened.isFile()) return false;
		// A tail usually starts inside a record, and that record's own tail can be valid JSON of
		// its own. One byte before the window says whether it does: the read takes it too, so the
		// fragment can be dropped and only whole physical lines are parsed.
		const start = Math.max(0, opened.size - READ_BACK_BYTES);
		const from = start > 0 ? start - 1 : 0;
		const length = opened.size - from;
		const buf = Buffer.allocUnsafe(length);
		const read = fs.readSync(handle, buf, 0, length, from);
		const text = buf.subarray(0, read).toString("utf8");
		if (!holdsDeathLine(wholeLines(text, from > 0), token, subagent)) return false;
		// The bytes are this inode's; the claim is about the name. A rename between the open and
		// now leaves them a moved file's, where no reader of the log will find them.
		const named = fs.statSync(file);
		return named.dev === opened.dev && named.ino === opened.ino;
	} catch {
		return false;
	} finally {
		if (handle !== undefined) {
			try {
				fs.closeSync(handle);
			} catch {
				// The descriptor is this function's own; a failed close changes no answer.
			}
		}
	}
}

/**
 * The whole physical lines of `text`. When the read began one byte inside the file (`probed`),
 * that byte says whether the window starts at a line boundary: a newline means it does and only
 * the probe itself is dropped, anything else means the window opened inside a record and that
 * record's fragment goes with it. A fragment kept is a line that was never written as one, and
 * its suffix can be valid JSON — a record with a torn write's leavings in front of it would then
 * read as a record a reader will find.
 */
function wholeLines(text: string, probed: boolean): string[] {
	if (!probed) return text.split("\n");
	if (text.startsWith("\n")) return text.slice(1).split("\n");
	const boundary = text.indexOf("\n");
	return boundary < 0 ? [] : text.slice(boundary + 1).split("\n");
}

/**
 * Whether `lines`, whole lines of the log, hold the death record of `subagent` under `token`.
 *
 * THE WHOLE RECORD, not a prefix and a token. A log holds records of every kind, and several can
 * carry a launch token: a warning that quotes the death message, a mirror of the record under
 * another subagent's id, an object with the right message and none of the fields. None of them
 * is the line a lead reads to learn that THIS subagent died, so none may stand in for it. The
 * record must be at `error`, its message must be the death message exactly, its launch must be
 * this launch, its id must be this subagent's, and every field a death line always carries must
 * be there and of the right type.
 */
function holdsDeathLine(lines: readonly string[], token: string, subagent: string): boolean {
	for (const line of lines) {
		if (!line.includes(token)) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// A record a torn write cut in half is no record; it carries the token all the same.
			continue;
		}
		if (isDeathRecordOf(parsed, token, subagent)) return true;
	}
	return false;
}

/**
 * The stages a death line can carry; a record naming anything else is not one. A `satisfies`
 * over the stage union, not a `Set`, so adding a fifth stage without adding it here is a type
 * error rather than a silent "every death of that stage reads as unnamed".
 */
const DEATH_STAGES = {
	setup: true,
	drive: true,
	teardown: true,
	"worker-lost": true,
} satisfies Record<SubagentRunDeathStage, true>;

/** Whether `parsed`, one line of the log, is the death record of `subagent` under `token`. */
function isDeathRecordOf(parsed: unknown, token: string, subagent: string): boolean {
	if (typeof parsed !== "object" || parsed === null) return false;
	const record = parsed as Record<string, unknown>;
	if (record.level !== "error") return false;
	if (record.message !== SUBAGENT_RUN_DEATH_MESSAGE) return false;
	if (record.launch !== token || record.id !== subagent) return false;
	if (typeof record.agent !== "string" || typeof record.error !== "string") return false;
	if (typeof record.transcript !== "string" || typeof record.durationMs !== "number") return false;
	if (typeof record.stage !== "string" || !Object.hasOwn(DEATH_STAGES, record.stage)) return false;
	// The field the stage owns, as `SubagentRunDeath` requires of a line whoever wrote it.
	return record.stage !== "teardown" || typeof record.callerHeldResult === "boolean";
}

/**
 * Watch one launch, so the run it places is named once ON DISK. A worker's records are written by
 * main (`thread/worker-log.ts` posts them, and main emits them here), so a run whose worker named
 * its death and then died before its reply landed must not be named a second time by main's
 * worker-loss path. Hand {@link SubagentRunDeathWatch.token} to the thread that runs it, so its
 * record carries the token back, and close the watch when the launch ends.
 *
 * NAMED MEANS A READ OF THE LOG FILE FOUND IT. Nothing is remembered from the record's own
 * journey: no sink is registered here, no `LogFileWrite` is consulted, and no verdict is kept.
 * Each read of {@link SubagentRunDeathWatch.named} asks the log again
 * ({@link launchIsInTheLog}), for the subagent this launch was opened for, at the moment the
 * answer decides something. A write that reported success proves nothing a reader can use — the
 * name can be re-pointed around any check inside the sink — and the sinks are side channels a
 * lead's tooling may or may not be reading, while the file is what a lead reads. A line the read
 * does not find leaves the launch unnamed and the worker-loss path writes its own: the cost of
 * that reading is one duplicate line, and the cost of the other is the silence this whole line
 * exists to prevent.
 *
 * WHEN THE READ FINDS NOTHING THOUGH THE RECORD LANDED, which is a duplicate and never a
 * silence: no file transport is configured, so there is no log to read; no record has been
 * written yet, so the transport has chosen no name; the read itself failed (an unreadable log,
 * a name that moved, or a pathname that is not a regular file); or the record has scrolled past
 * the tail this reads ({@link READ_BACK_BYTES}). Each costs one more line for a launch a reader
 * groups anyway.
 *
 * Not among them: a thread that forwards its records, where `logger.activeLogPath()` is
 * `undefined` because main owns the file. Both call sites of this function are main's — a
 * worker has no pool to place a run with (`task/executor.ts` builds one only on the main
 * thread, and `thread/subagent-worker.ts` refuses otherwise), and a follow-up turn returns to
 * main before it reaches the watch. A watch on a forwarding thread would read nothing and name
 * every lost run twice; no code path opens one.
 */
export function watchSubagentRunDeath(subagent: string): SubagentRunDeathWatch {
	const launch: OpenLaunch = { token: Snowflake.next(), subagent };
	openLaunches.set(launch.token, launch);
	return {
		token: launch.token,
		get named(): boolean {
			// Read now, at the moment the answer decides something, and for the subagent this
			// launch was opened for. A value taken earlier is a fact about an earlier state of
			// the log, and an identity taken from a record is a fact about that record.
			return launchIsInTheLog(launch.token, launch.subagent);
		},
		close(): void {
			openLaunches.delete(launch.token);
		},
	};
}

/** One launch's watch; see {@link watchSubagentRunDeath}. */
export interface SubagentRunDeathWatch {
	/** This launch's token: the run it places carries it in its death line. */
	readonly token: string;
	/**
	 * Whether the log file a reader opens holds this launch's death record AT THE MOMENT OF THE
	 * READ. Each read asks the file again: a record written and then moved out from under the
	 * name leaves this `false`, however it read before. A `false` means the launch is still owed
	 * a record on disk, and the caller that reads this is the one path that can still write one,
	 * so read it where the decision is made and not before.
	 */
	readonly named: boolean;
	/** The launch has ended: stop watching for it. */
	close(): void;
}

/**
 * Write one death line. Nothing here marks the launch named: that is read from the log when it
 * is asked ({@link SubagentRunDeathWatch.named}), because a write that failed and one that
 * landed return here alike, and a record that landed can be moved away afterwards.
 */
export function logSubagentRunDeath(death: SubagentRunDeath): void {
	logger.error(SUBAGENT_RUN_DEATH_MESSAGE, { ...death });
}
