/**
 * Which entries go cold ({@link coldBoundary}). The model context only needs
 * the entries of the current branch from the latest compaction's cut on
 * ({@link coldCutPathIndex}). An entry before the cut, or off the current
 * branch, goes cold, unless its kind keeps it whole wherever it lies or its
 * position on the path keeps it whole ({@link entriesKeptWholeOnPath}); from
 * the cut on, the records no context or turn reads go cold too, but for the
 * newest of a kind kept whole by position, as does a compaction older than
 * every compaction a context build reads. The kind rules are one table, keyed
 * by entry type and, for a `custom` entry, by `customType` ({@link coldKindOf});
 * the position rules follow it. Beside it, the carry table says which entries
 * before a compaction's cut its resume record copies ({@link carryOf}).
 */
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { completedRewindFromEntry, isSuccessfulCheckpointEntry } from "./checkpoint-entries";
import { approvedPlanFileOf } from "./cold-message";
import { CONTEXT_NOTES_ENTRY_TYPE, contextNotesEntriesRead } from "./context-notes";
import { DATE_CWD_REMINDER_CUSTOM_TYPE } from "./date-cwd-reminder";
import { readSessionExit, SESSION_EXIT_CUSTOM_TYPE, TOOL_EXECUTION_START_CUSTOM_TYPE } from "./exit-diagnostics";
import {
	isRecordedRecall,
	MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
	MEMORY_RECALL_ENTRY_TYPE,
	MEMORY_RECALL_MESSAGE_TYPE,
} from "../memory-backend/recall-entry";
import { REWIND_REPORT_MESSAGE_TYPE } from "./messages";
import { getReadableCompactionEntry, isRolloverRequestEntry } from "./session-context";
import { storedPromptOfEntry } from "./session-tools";
import { sessionTransferDetails } from "./session-transfer-marker";
import {
	type CompactionEntry,
	GOAL_COMPLETED_CUSTOM_TYPE,
	MODEL_CANDIDATES_ENTRY_TYPE,
	RESUME_STAND_IN_CUSTOM_TYPE,
	type SessionEntry,
	TITLE_CHANGE_ENTRY_TYPE,
	TODO_HUD_STATE_CUSTOM_TYPE,
	todoSnapshotPhases,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "./session-entries";
import { TOOL_RESULT_PRUNE_CUSTOM_TYPE } from "./tool-result-prunes";

/** What an entry's kind says about where it lies. */
export interface ColdKind {
	/** It stays whole wherever it lies. */
	readonly wholeByKind: boolean;
	/**
	 * It goes to the store from the cut on too, unless kept whole by position
	 * ({@link entriesKeptWholeOnPath}): a record no turn reads, or one a newer
	 * entry of its kind supersedes, of which only the newest on the path is
	 * read whole.
	 */
	readonly storedPastCut: boolean;
	/**
	 * A `custom` type of the core that goes cold with every value but the tree
	 * fields, `customType` and a small `runtime` read back from the store
	 * however small. The `runtime` stays because `/session` reads it of every
	 * entry.
	 */
	readonly coreCustom: boolean;
}

const GOES_COLD: ColdKind = { wholeByKind: false, storedPastCut: false, coreCustom: false };
const KEPT_WHOLE: ColdKind = { wholeByKind: true, storedPastCut: false, coreCustom: false };
const STORED_PAST_CUT: ColdKind = { wholeByKind: false, storedPastCut: true, coreCustom: false };

/**
 * The `custom` type of the patch records that hold the new values of the
 * entries they patch, which a load applies to those entries; no turn reads
 * the records themselves.
 */
const PATCH_RECORD_CUSTOM_TYPE = "entry_patch";

/** The kind rules: by entry type, and for a `custom` entry by its `customType`. */
interface ColdKindTable {
	readonly entryTypes: ReadonlyMap<string, ColdKind>;
	readonly customTypes: ReadonlyMap<string, ColdKind>;
}

let coldKindTable: ColdKindTable | undefined;

function coldKinds(): ColdKindTable {
	// Built at the first lookup, not when this module loads: the modules that
	// define these types can still be loading then, in an import cycle through this one.
	coldKindTable ??= {
		entryTypes: new Map<string, ColdKind>([
			// The selections a resume restores: model of each role, thinking level,
			// service tier, TTSR rules, labels, credential pins, `/clear`
			// boundaries, usage, titles.
			["model_change", KEPT_WHOLE],
			["thinking_level_change", KEPT_WHOLE],
			["service_tier_change", KEPT_WHOLE],
			["ttsr_injection", KEPT_WHOLE],
			["label", KEPT_WHOLE],
			["credential_pin", KEPT_WHOLE],
			["reset_boundary", KEPT_WHOLE],
			["model_usage", KEPT_WHOLE],
			[TITLE_CHANGE_ENTRY_TYPE, KEPT_WHOLE],
			// Only the newest on the path is read whole; of an older one a resume
			// reads only its mode and the approved plan file it names, both in
			// memory (`COLD_APPROVED_PLAN_FILE`).
			["mode_change", STORED_PAST_CUT],
		]),
		customTypes: new Map<string, ColdKind>([
			[PATCH_RECORD_CUSTOM_TYPE, STORED_PAST_CUT],
			// A user's edit of the to-do list holds the whole list, of which the
			// restore reads only the newest snapshot on the path, kept whole by position.
			[USER_TODO_EDIT_CUSTOM_TYPE, { wholeByKind: false, storedPastCut: true, coreCustom: true }],
			// A tool start marker is read only for the calls left pending at the end
			// of the branch, which lie after the cut.
			[TOOL_EXECUTION_START_CUSTOM_TYPE, { wholeByKind: false, storedPastCut: false, coreCustom: true }],
			// A resume reads only the newest exit record's kind and how many tool
			// calls were pending, not their arguments.
			[SESSION_EXIT_CUSTOM_TYPE, STORED_PAST_CUT],
			// A goal's completion record holds the objective its mode changes hold.
			[GOAL_COMPLETED_CUSTOM_TYPE, STORED_PAST_CUT],
			// Only the newest to-do HUD choice on the path is read whole.
			[TODO_HUD_STATE_CUSTOM_TYPE, STORED_PAST_CUT],
			// The context reads only the notebook revisions it builds from, kept whole by position.
			[CONTEXT_NOTES_ENTRY_TYPE, GOES_COLD],
		]),
	};
	return coldKindTable;
}

/**
 * What `entry`'s kind says about where it lies: a `custom` type the table
 * does not name is extension or feature state, kept whole; any other entry
 * type it does not name goes cold.
 */
export function coldKindOf(entry: SessionEntry): ColdKind {
	const kinds = coldKinds();
	if (entry.type === "custom") return kinds.customTypes.get(entry.customType) ?? KEPT_WHOLE;
	return kinds.entryTypes.get(entry.type) ?? GOES_COLD;
}

/**
 * What a compaction's resume record (`resume-record.ts`) copies of the entries
 * of one kind that lie before the compaction's cut, "the path" being the
 * branch the compaction is appended to: the newest on the path, the newest on
 * any branch, every one on the path, every one, or none.
 */
export type CarryRule = "newest-on-path" | "newest" | "all-on-path" | "all" | "none";

const CARRY_RULES: Record<CarryRule, true> = {
	"newest-on-path": true,
	newest: true,
	"all-on-path": true,
	all: true,
	none: true,
};

/**
 * The short form of an extension's carry rule ({@link registerCarryRule}): `key` names a field of a `custom` entry's
 * `data` or a `custom_message`'s `details` whose value keeps one newest entry apart for each value (a newest rule);
 * `untilField` names such a field holding the Unix ms the entry stays in force until, and `maxAgeMs` keeps an entry
 * in force for that long from its `timestamp`: an entry no longer in force at the compaction is not carried, the
 * earlier of the two counting where both are given. `version` as in {@link CarryRuleSpec}.
 */
export interface CarryRuleOptions {
	readonly key?: string;
	readonly untilField?: string;
	readonly maxAgeMs?: number;
	readonly version?: number | string;
}

/** What a carry rule's functions know of the record being built and of the entry they read. */
export interface CarryContext {
	/** The id of the session the record is for. */
	readonly sessionId: string;
	/** The compaction's time (Unix ms). */
	readonly now: number;
	/** Whether the entry lies on the path, the branch the compaction is appended to. */
	readonly onPath?: boolean;
	/**
	 * For an entry on the path: the newest time (Unix ms of its `timestamp`) of a `message` or `custom_message`
	 * on the path up to and including it, as a running maximum; undefined off the path and before any such entry.
	 */
	readonly pathTime?: number;
}

/**
 * The full form of an extension's carry rule ({@link registerCarryRule}), for the entries of one `customType` (a
 * `custom` entry or a `custom_message`) or of one tool's results (`toolResult` messages of that `toolName`). Which
 * entries are kept follows `rule` over the entries `accepts` takes, each in force (`untilField`, `maxAgeMs`):
 * - `accepts`: the entries the extension's readers take; one they pass over (a malformed record, another session's)
 *   is neither carried nor displaces an older one.
 * - `key`: for a newest rule, one entry is kept for each value: a `data`/`details` field name, or a function of the
 *   entry giving one key or several (an entry with several keys is kept while it is the newest of any of them).
 * - `limit`: at most this many entries of the kind are kept, the newest. With an expiry (`untilField`, `maxAgeMs`) an
 *   older entry is kept too while fewer than `limit` newer kept ones stay in force as long as it does, since it is
 *   among the newest in force again once they end; with a newest rule and an expiry, where a newer entry of a key may
 *   end sooner than the one it replaces, every newest in force is kept. So a record built on the previous one keeps
 *   what one built from every entry keeps, and the extension's readers apply the limit.
 * - `project`: the copy the record keeps, holding only what the readers read; the record keeps the entry's `type`,
 *   `id`, `parentId`, `timestamp` and `customType` whatever it returns. A projected copy is projected again when a
 *   later record is built on this one, so `project` must give its own output back unchanged.
 * - `fold`: for a newest rule, the entry the record keeps for each key is the fold of the key's entries in file
 *   order (`kept` is the previous result, undefined at first, then each entry's copy): derived state the
 *   extension's readers read in place of those entries, such as a map of the newest value of each event. A later
 *   record folds the newer entries onto this one's result, so `fold` must take its own output as `kept`; an
 *   undefined result keeps nothing for the key. A fold's copy is kept whether its key's newest entry is in force or
 *   not, as a later entry of the key folds onto every earlier one; the extension's readers apply the expiry. A
 *   projected or folded copy keeps the key and expiry of the entry it was made from, whatever fields it holds.
 * - `version`: a value the extension raises whenever what a function gives changes without its source text changing
 *   (a helper it calls, imported code, captured configuration). The record holds a digest of every rule, the source
 *   text of each function and the version included, and a record is built on, and read, only under the same rules.
 *
 * A function that throws leaves the compaction's record out, with a warning naming the rule
 * ({@link CarryRuleError}); the compaction itself is written.
 */
export interface CarryRuleSpec {
	readonly rule: CarryRule;
	readonly accepts?: (entry: SessionEntry, context: CarryContext) => boolean;
	readonly key?: string | ((entry: SessionEntry, context: CarryContext) => string | readonly string[] | undefined);
	readonly untilField?: string;
	readonly maxAgeMs?: number;
	readonly limit?: number;
	readonly version?: number | string;
	readonly project?: (entry: SessionEntry) => SessionEntry;
	readonly fold?: (
		kept: SessionEntry | undefined,
		entry: SessionEntry,
		context: CarryContext,
	) => SessionEntry | undefined;
}

/** How a resume record carries one entry ({@link carryOf}). */
export interface EntryCarry {
	readonly rule: CarryRule;
	/** The entry's kind, which a record over its size cap names. */
	readonly kind: string;
	/** For a newest rule, what one newest entry of the kind is kept for: a role, a provider, a scope; `""` for one. */
	readonly key: string;
	/** For a newest rule whose entry stands for several keys: each of them ({@link key} is the first). */
	readonly keys?: readonly string[];
	/** Unix ms the entry stays in force until: it is carried only while that is later than the compaction. */
	readonly until?: number;
	/** An extension's rule of the entry's kind, for its `limit`, `project` and `fold` ({@link CarryRuleSpec}). */
	readonly spec?: CarryRuleSpec;
	/** The name the extension declared {@link spec} under: a `customType` or a tool's name. */
	readonly name?: string;
}

/**
 * The key and expiry a previous record stored for a copy an extension's rule made (`ResumeCarriedEntry.derived`):
 * those of the entry it was made from, which the made copy need not hold the fields of.
 */
export interface DerivedCarry {
	readonly key: string;
	readonly keys?: readonly string[];
	readonly until?: number;
}

/** A function of the extension rule `rule` threw while a record was built: the record is left out. */
export class CarryRuleError extends Error {
	constructor(
		readonly rule: string,
		readonly part: "accepts" | "key" | "project" | "fold",
		readonly reason: unknown,
	) {
		super(`the carry rule of "${rule}" threw in its \`${part}\`: ${String(reason)}`);
		this.name = "CarryRuleError";
	}
}

/** `call()`, a call of the `part` function of the extension rule `rule`; what it throws becomes a {@link CarryRuleError}. */
export function callCarryRule<T>(rule: string, part: CarryRuleError["part"], call: () => T): T {
	try {
		return call();
	} catch (error) {
		throw new CarryRuleError(rule, part, error);
	}
}

/**
 * A rule of the carry table: `kind` names a kind several entry types share
 * (else the type is the kind), `takes` tells an entry the kind's readers take
 * from one they pass over (carried as `none`), `key` gives the value (or the
 * values) a newest rule keeps one entry for, and `until` as in
 * {@link EntryCarry}.
 */
interface CarrySpec {
	readonly rule: CarryRule;
	readonly kind?: string;
	readonly takes?: (entry: SessionEntry) => boolean;
	readonly key?: (entry: SessionEntry) => unknown;
	readonly until?: (entry: SessionEntry) => number | undefined;
}

/** The carry rules: by entry type, by `customType` of a `custom` entry or a `custom_message`, and for messages. */
interface CarryTable {
	readonly entryTypes: ReadonlyMap<string, CarrySpec>;
	readonly customTypes: ReadonlyMap<string, CarrySpec>;
	/** The kinds of `message` entries a resume reads, the first that takes an entry being its kind; any other carries none. */
	readonly messages: readonly CarrySpec[];
}

/**
 * The kind of the newest assistant reply on the path, carried for the model
 * a context names the default when the path holds no explicit default model
 * change (`buildSessionContext`); the record drops it where it carries one.
 */
export const DEFAULT_MODEL_INFERENCE_KIND = "assistant-model";
/** The kind of the canonical to-do snapshots, whose newest on the path the HUD choice the record carries targets. */
export const TODO_SNAPSHOT_KIND = "todo";
/** The kind of the prompt digest records, of which the record keeps the newest two of distinct digests. */
export const PROMPT_DIGEST_KIND = "custom:system-prompt-digest";
/** The kinds of the settings hold records, which `#recordedHold` reads from a prompt transition on. */
export const PROMPT_HOLD_KINDS: ReadonlySet<string> = new Set([
	"custom:system-prompt-hold",
	"custom:system-prompt-hold-end",
	"custom:system-prompt-held-settings",
]);
/** The kind of the memory change reports, carried from the newest recall of their scope or `/clear` on. */
export const MEMORY_CHANGES_KIND = `custom_message:${MEMORY_RECALL_CHANGES_MESSAGE_TYPE}`;
/** The kind of the hidden memory recall messages, which `resume-record.ts` selects with the recall each names. */
export const HIDDEN_RECALL_KIND = `custom_message:${MEMORY_RECALL_MESSAGE_TYPE}`;
/** The kind of the memory recall records, kept by scope and by text. */
export const MEMORY_RECALL_KIND = `custom:${MEMORY_RECALL_ENTRY_TYPE}`;

const NONE: CarrySpec = { rule: "none" };
const ALL: CarrySpec = { rule: "all" };
const ALL_ON_PATH: CarrySpec = { rule: "all-on-path" };
const NEWEST: CarrySpec = { rule: "newest" };
const NEWEST_ON_PATH: CarrySpec = { rule: "newest-on-path" };
/** The newest snapshot the to-do list restores from: a `todo` result or a user's edit of the list. */
const TODO_SNAPSHOT: CarrySpec = {
	rule: "newest-on-path",
	kind: TODO_SNAPSHOT_KIND,
	takes: entry => todoSnapshotPhases(entry) !== undefined,
};

/** A `data` field of a `custom` entry, or a `details` field of a `custom_message`. */
function payloadField(entry: SessionEntry, field: string): unknown {
	const payload = entry.type === "custom" ? entry.data : entry.type === "custom_message" ? entry.details : undefined;
	return isRecord(payload) ? payload[field] : undefined;
}

/** A memory recall record a reader takes: one of the shape `recall-entry.ts` records, of whichever scope. */
function isMemoryRecall(entry: SessionEntry): boolean {
	const text = payloadField(entry, "text");
	return typeof text === "string" && isRecordedRecall([entry], text);
}

let carryTable: CarryTable | undefined;

function carryKinds(): CarryTable {
	// Built at the first lookup, as the cold-kind table is: the modules that
	// define these types can still be loading when this one loads.
	carryTable ??= {
		entryTypes: new Map<string, CarrySpec>([
			// The selections a resume restores: the model of each role, thinking
			// level, service tier, `/clear` boundary, title and the credential pin
			// of each provider. `resume-record.ts` also keeps the model changes a
			// fallback restore walks back through, and the thinking level before each.
			[
				"model_change",
				{
					rule: "newest-on-path",
					takes: entry => entry.type === "model_change" && !!entry.model,
					key: entry => (entry.type === "model_change" ? (entry.role ?? "default") : undefined),
				},
			],
			["thinking_level_change", NEWEST_ON_PATH],
			["service_tier_change", NEWEST_ON_PATH],
			["reset_boundary", NEWEST_ON_PATH],
			[TITLE_CHANGE_ENTRY_TYPE, NEWEST_ON_PATH],
			// `extractSessionInit` takes the newest of every branch.
			["session_init", NEWEST],
			[
				"credential_pin",
				{ rule: "newest-on-path", key: entry => (entry.type === "credential_pin" ? entry.provider : undefined) },
			],
			// The mode is the newest change's; the approved plan the newest that
			// enters plan mode or names a plan decides, which can be older.
			[
				"mode_change",
				{
					rule: "newest-on-path",
					key: entry =>
						entry.type === "mode_change" &&
						(entry.mode === "plan" || entry.mode === "plan_paused" || approvedPlanFileOf(entry) !== null)
							? "plan"
							: "mode",
				},
			],
			// Every rule injected on the path stays injected.
			["ttsr_injection", ALL_ON_PATH],
			// Usage counts in the record's totals; `resume-record.ts` keeps the side calls just before the first kept
			// entry, which `session-stats.ts` counts in the context's window.
			["model_usage", NONE],
			// A label's target is older than the label, so before the cut too.
			["label", NONE],
			["compaction", NONE],
			["branch_summary", NONE],
		]),
		customTypes: new Map<string, CarrySpec>([
			[USER_TODO_EDIT_CUSTOM_TYPE, TODO_SNAPSHOT],
			// tools/todo.ts: the newest valid choice for the current snapshot; `resume-record.ts`
			// keeps the one for the snapshot the record carries.
			[
				TODO_HUD_STATE_CUSTOM_TYPE,
				{
					rule: "newest-on-path",
					takes: entry => {
						const visibility = payloadField(entry, "visibility");
						return visibility === "dismissed" || visibility === "revealed";
					},
					key: entry => `${payloadField(entry, "sourceEntryId")}\0${payloadField(entry, "fingerprint")}`,
				},
			],
			// exit-diagnostics.ts: the newest exit record `readSessionExit` reads.
			[SESSION_EXIT_CUSTOM_TYPE, { rule: "newest-on-path", takes: entry => readSessionExit(entry) !== undefined }],
			[GOAL_COMPLETED_CUSTOM_TYPE, NEWEST_ON_PATH],
			// A completed rewind's report: the checkpoint state is the newest of it and a successful checkpoint.
			[
				REWIND_REPORT_MESSAGE_TYPE,
				{
					rule: "newest-on-path",
					kind: "checkpoint",
					takes: entry => completedRewindFromEntry(entry) !== undefined,
				},
			],
			// retry-fallback-chains.ts: the newest record of the active branch, whatever its shape.
			[MODEL_CANDIDATES_ENTRY_TYPE, NEWEST_ON_PATH],
			// provider-fallback-record.ts: the newest well-formed record.
			[
				"provider-fallbacks",
				{
					rule: "newest",
					takes: entry => payloadField(entry, "version") === 1 && Array.isArray(payloadField(entry, "fallbacks")),
				},
			],
			// session-transfer.ts: the newest marker `lastSessionTransfer` reads, a `custom_message`.
			["session-transfer", { rule: "newest", takes: entry => sessionTransferDetails(entry) !== undefined }],
			// agent-session.ts: every cooldown still running, on any branch.
			[
				"model-cooldown",
				{
					rule: "all",
					takes: entry => typeof payloadField(entry, "untilMs") === "number",
					until: entry => payloadField(entry, "untilMs") as number,
				},
			],
			// model-mentions.ts: replayed in order along the path.
			["model_mention", ALL_ON_PATH],
			[CONTEXT_NOTES_ENTRY_TYPE, ALL_ON_PATH],
			// Each placement on the path since the last `/clear` is replayed.
			[DATE_CWD_REMINDER_CUSTOM_TYPE, ALL_ON_PATH],
			// session-tools.ts and append-only-system-prompt.ts: the newest prompt `storedPromptOfEntry` reads that the
			// path stores for each digest (an append-only record, with a model key, is read only after the newest
			// compaction), the newest tool definitions digest, and the newest prompt digest of each digest, of which
			// `resume-record.ts` keeps the newest two (the second bounds a settings hold), and the hold records from the
			// second on.
			[
				"system-prompt",
				{
					rule: "newest-on-path",
					takes: entry => storedPromptOfEntry(entry) !== undefined,
					key: entry => payloadField(entry, "digest"),
				},
			],
			[
				"system-prompt-digest",
				{
					rule: "newest-on-path",
					key: entry => (entry.type === "custom" ? (stringifyJson(entry.data) ?? "") : ""),
				},
			],
			["tool-definitions-digest", NEWEST_ON_PATH],
			["system-prompt-hold", ALL],
			["system-prompt-hold-end", ALL],
			["system-prompt-held-settings", ALL],
			// hindsight/retain-entry.ts and append-entry.ts: `resume-record.ts` selects the position, the pending
			// window and the messages a retain reads past them, as those readers read them.
			["hindsight_retain", NONE],
			["hindsight_append", NONE],
			["hindsight_retain_pending", NONE],
			["hindsight_append_pending", NONE],
			// recall-entry.ts: the newest valid recall of each scope and of each text since `/clear`
			// (`isRecordedRecall` takes any of them), and every change report since the newest recall of its scope
			// (`resume-record.ts` drops the older ones). `resume-record.ts` also keeps the newest recall of each scope
			// that a turn followed, and the hidden recall messages with the recall each repeats.
			[
				MEMORY_RECALL_ENTRY_TYPE,
				{
					rule: "newest-on-path",
					kind: MEMORY_RECALL_KIND,
					takes: isMemoryRecall,
					key: entry => [`scope:${payloadField(entry, "scope")}`, `text:${payloadField(entry, "text")}`],
				},
			],
			[MEMORY_RECALL_CHANGES_MESSAGE_TYPE, ALL_ON_PATH],
			[MEMORY_RECALL_MESSAGE_TYPE, NONE],
			// Records whose targets lie before them, so before the cut too, and
			// tool start markers, read only for calls still pending at the end,
			// which `resume-record.ts` keeps from the newest assistant reply on.
			[PATCH_RECORD_CUSTOM_TYPE, NONE],
			[TOOL_RESULT_PRUNE_CUSTOM_TYPE, NONE],
			[TOOL_EXECUTION_START_CUSTOM_TYPE, NONE],
			// agent-session.ts: read back to the newest compaction only.
			["plan-reference-prompt", NONE],
			// A record's stand-in, carried only where its place is read (`resume-record.ts`).
			[RESUME_STAND_IN_CUSTOM_TYPE, NONE],
		]),
		messages: [
			{ rule: "newest-on-path", kind: "checkpoint", takes: isSuccessfulCheckpointEntry },
			TODO_SNAPSHOT,
			{
				rule: "newest-on-path",
				kind: DEFAULT_MODEL_INFERENCE_KIND,
				takes: entry =>
					entry.type === "message" && entry.message.role === "assistant" && entry.message.model !== "<synthetic>",
			},
		],
	};
	return carryTable;
}

/** Carry rules extensions declared for their own `customType`s and tools ({@link registerCarryRule}). */
const registeredCarryRules = new Map<string, CarryRuleSpec>();
/** The build of the extension that declared each rule, where its loader gave one ({@link registerCarryRule}). */
const registeredBuilds = new Map<string, string>();
/** Tools whose `onSession` reads the session: their results, with no rule declared, are carried wherever they lie. */
const sessionReadingTools = new Set<string>();

/**
 * Declare what a compaction's resume record carries of the entries named
 * `name`: the `custom` entries and `custom_message`s of that `customType`, and
 * the results of the tool of that name. `rule` is a {@link CarryRule} with the
 * short options of {@link CarryRuleOptions}, or a {@link CarryRuleSpec}. A
 * `custom` type or `custom_message` type no rule names is carried wherever it
 * lies, and so are the results of a tool whose `onSession` reads the session
 * ({@link noteSessionReadingTool}). A later declaration for the same name
 * replaces an earlier one; a record built under other declarations is not
 * built on ({@link carryRulesDigest}). `build` identifies the code of the
 * extension that declares the rule (the extension loader gives a hash of its
 * module file's bytes): a record built under another build of the extension
 * is not read either, whatever its functions' source text. Throws for a rule
 * that is none of them, for options of another shape, and for a type the core
 * writes, which keeps the core's rule.
 */
export function registerCarryRule(
	name: string,
	rule: CarryRule | CarryRuleSpec,
	options: CarryRuleOptions = {},
	build?: string,
): void {
	const spec: CarryRuleSpec = typeof rule === "string" ? { rule, ...options } : rule;
	if (!Object.hasOwn(CARRY_RULES, spec.rule)) {
		throw new TypeError(`registerCarryRule: "${spec.rule}" is not one of ${Object.keys(CARRY_RULES).join(", ")}`);
	}
	const { key, untilField, maxAgeMs, limit, version, accepts, project, fold } = spec;
	const isFunction = (value: unknown) => value === undefined || typeof value === "function";
	if (
		(key !== undefined && typeof key !== "function" && (typeof key !== "string" || key === "")) ||
		(untilField !== undefined && (typeof untilField !== "string" || untilField === "")) ||
		(maxAgeMs !== undefined && !(typeof maxAgeMs === "number" && maxAgeMs > 0 && Number.isFinite(maxAgeMs))) ||
		(limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) ||
		(version !== undefined && !(Number.isFinite(version) || (typeof version === "string" && version !== ""))) ||
		!isFunction(accepts) ||
		!isFunction(project) ||
		!isFunction(fold)
	) {
		throw new TypeError(
			"registerCarryRule: `key` must be a field name or a function, `untilField` a field name, `maxAgeMs` a " +
				"positive number, `limit` a positive whole number, `version` a number or a string, and `accepts`, " +
				"`project` and `fold` functions",
		);
	}
	if (fold !== undefined && spec.rule !== "newest" && spec.rule !== "newest-on-path") {
		throw new TypeError("registerCarryRule: `fold` keeps one entry for each key, so it takes a newest rule");
	}
	if (carryKinds().customTypes.has(name)) {
		throw new Error(`registerCarryRule: "${name}" is a core entry type, whose carry rule is fixed`);
	}
	registeredCarryRules.set(name, { ...spec });
	if (build === undefined) registeredBuilds.delete(name);
	else registeredBuilds.set(name, build);
	registeredRulesDigest = undefined;
}

/**
 * Note that the tool `name` reads the session in its `onSession`: with no rule declared for it
 * ({@link registerCarryRule}), a compaction's resume record carries its results wherever they lie.
 */
export function noteSessionReadingTool(name: string): void {
	if (sessionReadingTools.has(name)) return;
	sessionReadingTools.add(name);
	registeredRulesDigest = undefined;
}

let registeredRulesDigest: string | undefined;

/**
 * A digest of the carry rules extensions declared ({@link registerCarryRule}), each function by its source text, with
 * each rule's `version` and the build of the extension that declared it, and of the tools whose results are carried
 * for their `onSession` ({@link noteSessionReadingTool}): a record holds the digest it was built under, and a later
 * record builds on it, and a reader reads it, only under the same rules.
 */
export function carryRulesDigest(): string {
	registeredRulesDigest ??= Bun.hash(
		JSON.stringify(
			[
				[...registeredCarryRules].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				[...sessionReadingTools].sort(),
				[...registeredBuilds].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			],
			(_key, value: unknown) => (typeof value === "function" ? `function:${String(value)}` : value),
		),
	).toString(16);
	return registeredRulesDigest;
}

/**
 * The table form of the rule an extension declared under `name` ({@link registerCarryRule}), for `context`: what its
 * `accepts` and `key` throw becomes a {@link CarryRuleError}.
 */
function registeredSpec(name: string, spec: CarryRuleSpec, context: CarryContext): CarrySpec {
	const { key, untilField, maxAgeMs, accepts } = spec;
	return {
		rule: spec.rule,
		takes: accepts && (entry => callCarryRule(name, "accepts", () => accepts(entry, context))),
		key:
			key === undefined
				? undefined
				: typeof key === "function"
					? entry => callCarryRule(name, "key", () => key(entry, context))
					: entry => stringifyJson(payloadField(entry, key)) ?? "",
		until:
			untilField === undefined && maxAgeMs === undefined
				? undefined
				: entry => {
						const field = untilField === undefined ? undefined : payloadField(entry, untilField);
						const until = typeof field === "number" ? field : untilField === undefined ? Infinity : -Infinity;
						const aged = maxAgeMs === undefined ? Infinity : Date.parse(entry.timestamp) + maxAgeMs;
						return Math.min(until, Number.isNaN(aged) ? -Infinity : aged);
					},
	};
}

/** The kind of `entry`, the rule it falls under and, where an extension declared that rule, the rule and its name. */
function carryRuleOf(entry: SessionEntry): { kind: string; spec?: CarrySpec; declared?: CarryRuleSpec; name?: string } {
	const table = carryKinds();
	if (entry.type === "message") {
		const spec = table.messages.find(candidate => candidate.takes?.(entry));
		const message = entry.message;
		if (spec || message.role !== "toolResult") return { kind: spec?.kind ?? entry.type, spec };
		const name = message.toolName;
		const declared = registeredCarryRules.get(name);
		if (declared) return { kind: `toolResult:${name}`, declared, name };
		return { kind: `toolResult:${name}`, spec: sessionReadingTools.has(name) ? ALL : undefined };
	}
	if (entry.type === "custom" || entry.type === "custom_message") {
		const kind = `${entry.type}:${entry.customType}`;
		const spec = table.customTypes.get(entry.customType);
		if (spec) return { kind: spec.kind ?? kind, spec };
		const declared = registeredCarryRules.get(entry.customType);
		return declared ? { kind, declared, name: entry.customType } : { kind, spec: ALL };
	}
	const spec = table.entryTypes.get(entry.type);
	return { kind: spec?.kind ?? entry.type, spec };
}

/** The kind a record over its size cap, or a warning, names `entry` by ({@link EntryCarry.kind}); calls no extension's function. */
export function carryKindOf(entry: SessionEntry): string {
	return carryRuleOf(entry).kind;
}

const NO_CONTEXT: CarryContext = { sessionId: "", now: 0 };

/**
 * How a compaction's resume record carries `entry`, for the record `context`
 * describes: by the carry table, by entry type, by `customType` for a `custom`
 * entry or a `custom_message`, and for a `message` by what its readers take it
 * as (a successful checkpoint, a to-do snapshot, an assistant reply naming its
 * model, a tool result an extension's rule names). A `custom` entry or
 * `custom_message` of a type neither the table nor an extension
 * ({@link registerCarryRule}) names is carried wherever it lies, and so is a
 * result of a tool whose `onSession` reads the session and that declares no
 * rule. A previous record's copy an extension's rule made (`derived`) keeps
 * the key and expiry the record stored for it, and the rule took it when it
 * made it. Where a reader derives its answer from several entries,
 * `resume-record.ts` selects past this table, as that reader reads them: the
 * model changes a fallback restore walks back through, the HUD choice of the
 * carried snapshot, the prompt transitions bounding a hold, the change reports
 * since a recall, the recalls a turn followed and the hidden recall messages,
 * Hindsight's positions and pending windows, the conversation's last entries,
 * the side calls in the context's usage window, the reply the prompt cache
 * observation reads, and the request an `experimental-context-rollover`
 * compaction takes from before its kept entries
 * ({@link compactionRolloverRequest}). An extension's function that throws
 * throws a {@link CarryRuleError}.
 */
export function carryOf(entry: SessionEntry, context: CarryContext = NO_CONTEXT, derived?: DerivedCarry): EntryCarry {
	const rule = carryRuleOf(entry);
	const { kind, declared, name } = rule;
	const spec = declared ? registeredSpec(name!, declared, context) : rule.spec;
	if (!spec || spec.rule === "none") return { rule: "none", kind, key: "" };
	if (derived && declared) {
		return {
			rule: spec.rule,
			kind,
			key: derived.key,
			keys: derived.keys,
			until: derived.until,
			spec: declared,
			name,
		};
	}
	if (spec.takes && !spec.takes(entry)) return { rule: "none", kind, key: "" };
	const keyed = spec.key?.(entry);
	const keys = Array.isArray(keyed) ? keyed.map(String) : undefined;
	if (keys?.length === 0) return { rule: "none", kind, key: "" };
	return {
		rule: spec.rule,
		kind,
		key: keys ? keys[0]! : String(keyed ?? ""),
		keys,
		until: spec.until?.(entry),
		...(declared && { spec: declared, name }),
	};
}

/** The compactions a context build on a path can start from. */
export interface ReadCompactions {
	/**
	 * The newest compaction on the path, the one a build with no model starts
	 * from, then the newest the model can replay when that is another one;
	 * null where the path has no compaction, or none the model can replay.
	 */
	readonly distinct: readonly (CompactionEntry | null)[];
}

/** {@link ReadCompactions} of `path` for `model`. */
export function readCompactions(path: readonly SessionEntry[], model: Model | undefined): ReadCompactions {
	const newest = getReadableCompactionEntry(path, undefined);
	const readable = model ? getReadableCompactionEntry(path, model) : newest;
	return { distinct: readable === newest ? [newest] : [newest, readable] };
}

/**
 * Entries of `path` kept whole before the cut although their type is not:
 * the newest `session_init` (the contract a revived subagent rebuilds from),
 * the newest canonical to-do snapshot, a `todo` result that records the list
 * or a user's edit of it (what the to-do list restores from), the newest to-do
 * HUD choice and the newest mode change (what a resume restores; of an older
 * one a resume reads only its mode and the approved plan file it names, both
 * in memory: `COLD_APPROVED_PLAN_FILE` in cold-message.ts), the notebook revisions every
 * context build reads ({@link contextNotesEntriesRead}), and the request the
 * context of an `experimental-context-rollover` compaction takes from before
 * its kept entries ({@link rolloverRequest}), for each of `compactions`.
 */
export function entriesKeptWholeOnPath(path: readonly SessionEntry[], compactions: ReadCompactions): Set<SessionEntry> {
	const kept = new Set<SessionEntry>(contextNotesEntriesRead(path));
	let sessionInit = false;
	let todo = false;
	let hudState = false;
	let modeChange = false;
	for (let index = path.length - 1; index >= 0 && !(sessionInit && todo && hudState && modeChange); index--) {
		const entry = path[index]!;
		if (entry.type === "session_init") {
			if (!sessionInit) kept.add(entry);
			sessionInit = true;
		} else if (entry.type === "mode_change") {
			if (!modeChange) kept.add(entry);
			modeChange = true;
		} else if (entry.type === "custom" && entry.customType === TODO_HUD_STATE_CUSTOM_TYPE) {
			if (!hudState) kept.add(entry);
			hudState = true;
		} else if (!todo && todoSnapshotPhases(entry)) {
			kept.add(entry);
			todo = true;
		}
	}
	for (const compaction of compactions.distinct) {
		const request = compaction ? compactionRolloverRequest(path, compaction, path.indexOf(compaction)) : -1;
		if (request !== -1) kept.add(path[request]!);
	}
	return kept;
}

/**
 * Index in `path` of the request the model context of `compaction`, at
 * `compactionIndex` on `path` (`path.length` for one not appended yet), takes
 * from before its kept entries, as `buildSessionContext` recovers it for an
 * `experimental-context-rollover` compaction: the newest request
 * ({@link isRolloverRequestEntry}) between the newest `/clear` boundary and
 * the compaction, when it lies before `firstKeptEntryId`. -1 for any other
 * compaction, and when a `/clear` boundary after the compaction starts the
 * context instead.
 */
export function compactionRolloverRequest(
	path: readonly SessionEntry[],
	compaction: CompactionEntry,
	compactionIndex: number,
): number {
	if (!isRecord(compaction.details) || compaction.details.kind !== "experimental-context-rollover") return -1;
	const resetIndex = path.findLastIndex(entry => entry.type === "reset_boundary");
	if (resetIndex > compactionIndex) return -1;
	const firstKeptIndex = path.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	for (let index = compactionIndex - 1; index > resetIndex; index--) {
		if (!isRolloverRequestEntry(path[index]!)) continue;
		return index < firstKeptIndex ? index : -1;
	}
	return -1;
}

/**
 * Index in `path` of the cut for the leaf that `path` ends at: the first entry
 * the context keeps ({@link compactionKeptStart}) of each of `compactions`,
 * whichever comes first. 0 (nothing cold) when the context uses no compaction.
 */
export function coldCutPathIndex(path: readonly SessionEntry[], compactions: ReadCompactions): number {
	let start = path.length;
	for (const compaction of compactions.distinct) {
		if (!compaction) return 0;
		start = Math.min(start, compactionKeptStart(path, compaction, path.indexOf(compaction)));
	}
	return start;
}

/**
 * Index in `entries` of the first entry kept by the compaction that is the last
 * of `entries`, for a load that has read the transcript up to that compaction:
 * the entry {@link compactionKeptStart} would find, searched only from `from`
 * on. A kept start before `from` gives `from`; a compaction whose kept entry
 * was not loaded keeps only itself.
 */
export function streamedKeptStart(
	entries: readonly SessionEntry[],
	compaction: CompactionEntry,
	from: number,
	isLoaded: (id: string) => boolean,
): number {
	const at = entries.length - 1;
	const { firstKeptEntryId, providerReplayThroughEntryId } = compaction;
	const keptId = firstKeptEntryId === "" ? providerReplayThroughEntryId : firstKeptEntryId;
	if (!keptId) return at;
	for (let index = at - 1; index >= from; index--) {
		if (entries[index]!.id !== keptId) continue;
		return keptId === firstKeptEntryId ? index : Math.min(index + 1, at);
	}
	return isLoaded(keptId) ? from : at;
}

/** Which entries are cold for one leaf and model. */
export interface ColdBoundary {
	/** By index in the entries it was computed for: 1 where the entry belongs in the store. */
	readonly cold: Uint8Array;
}

/**
 * Which of `entries` (file order) belong in the store while the leaf ends
 * `path`: every entry except those the context reads (the current path from
 * the cut on, but the records no context or turn reads there:
 * {@link ColdKind.storedPastCut}, and a compaction older than every compaction a
 * build reads, as the stale entry a snapcompact frame rescue replaces), those
 * kept whole by kind (`wholeByKind` of {@link coldKindOf}) and those kept whole by
 * position on the path ({@link entriesKeptWholeOnPath}). An entry off the
 * current path is cold wherever it lies.
 */
export function coldBoundary(
	entries: readonly SessionEntry[],
	path: readonly SessionEntry[],
	model: Model | undefined,
): ColdBoundary {
	const compactions = readCompactions(path, model);
	const cut = coldCutPathIndex(path, compactions);
	const whole = cut > 0 ? entriesKeptWholeOnPath(path, compactions) : new Set<SessionEntry>();
	const firstReadCompaction = cut > 0 ? firstReadCompactionIndex(path, compactions) : 0;
	for (let index = cut; index < path.length; index++) {
		const entry = path[index]!;
		if (cut > 0 && (coldKindOf(entry).storedPastCut || (entry.type === "compaction" && index < firstReadCompaction)))
			continue;
		whole.add(entry);
	}
	const cold = new Uint8Array(entries.length);
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (!whole.has(entry) && !coldKindOf(entry).wholeByKind) cold[index] = 1;
	}
	return { cold };
}

/**
 * Index in `path` of the oldest of `compactions`, the oldest compaction a
 * context build reads: the newest compaction, or the newest the model can
 * replay when that one is older; a build for the model passes over those
 * between them, reading their preserved data. Nothing reads a compaction
 * before it but for its small values (the display transcript marks it
 * superseded).
 */
function firstReadCompactionIndex(path: readonly SessionEntry[], compactions: ReadCompactions): number {
	let first = path.length;
	for (const compaction of compactions.distinct) first = Math.min(first, compaction ? path.indexOf(compaction) : 0);
	return first;
}

/** Whether the entry at index `index` belongs in the store under `boundary`; an entry added since is whole. */
export function belongsCold(boundary: ColdBoundary, index: number): boolean {
	return boundary.cold[index] === 1;
}
