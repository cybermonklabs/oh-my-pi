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
 * the position rules follow it. Beside it, the carry rules say which entries
 * of extensions' kinds before a compaction's cut its resume record copies ({@link carryOf}).
 */
import { compactionKeptStart } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "./append-only-system-prompt";
import { CONTEXT_NOTES_ENTRY_TYPE, contextNotesEntriesRead } from "./context-notes";
import { DATE_CWD_REMINDER_CUSTOM_TYPE } from "./date-cwd-reminder";
import { SESSION_EXIT_CUSTOM_TYPE, TOOL_EXECUTION_START_CUSTOM_TYPE } from "./exit-diagnostics";
import {
	MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
	MEMORY_RECALL_ENTRY_TYPE,
	MEMORY_RECALL_MESSAGE_TYPE,
} from "../memory-backend/recall-entry";
import { REWIND_REPORT_MESSAGE_TYPE } from "./messages";
import { getReadableCompactionEntry, isRolloverRequestEntry } from "./session-context";
import {
	type CompactionEntry,
	GOAL_COMPLETED_CUSTOM_TYPE,
	MODEL_CANDIDATES_ENTRY_TYPE,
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
			// Append-only requests read only the prompts since the newest compaction or `/clear`, which lie after the cut.
			[SYSTEM_PROMPT_CUSTOM_TYPE, GOES_COLD],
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
}

/**
 * The full form of an extension's carry rule ({@link registerCarryRule}), for the entries of one `customType` (a
 * `custom` entry or a `custom_message`) or of one tool's results (`toolResult` messages of that `toolName`). Which
 * entries are kept follows `rule` over the entries `accepts` takes, each in force (`untilField`, `maxAgeMs`):
 * - `accepts`: the entries the extension's readers take; one they pass over (a malformed record, another session's)
 *   is neither carried nor displaces an older one.
 * - `key`: for a newest rule, one entry is kept for each value: a `data`/`details` field name, or a function of the
 *   entry giving one key or several (an entry with several keys is kept while it is the newest of any of them).
 * - `version`: a value the extension raises whenever what a function gives changes without its source text changing
 *   (a helper it calls, imported code, captured configuration). The record holds a digest of every rule, the source
 *   text of each function and the version included, and a record is built on, and read, only under the same rules.
 *
 * A reader that derives state from several entries of a kind (a fold, a limit, a projection of the fields it reads)
 * declares a session reducer instead (`registerSessionReducer`), whose state the record stores. A function that
 * throws leaves the compaction's record out, with a warning naming the rule ({@link CarryRuleError}); the compaction
 * itself is written.
 */
export interface CarryRuleSpec {
	readonly rule: CarryRule;
	readonly accepts?: (entry: SessionEntry, context: CarryContext) => boolean;
	readonly key?: string | ((entry: SessionEntry, context: CarryContext) => string | readonly string[] | undefined);
	readonly untilField?: string;
	readonly maxAgeMs?: number;
	readonly version?: number | string;
}

/** The fields of {@link CarryRuleOptions}: the only options the short form takes. */
const CARRY_RULE_OPTION_FIELDS: Readonly<Record<keyof CarryRuleOptions, true>> = {
	key: true,
	untilField: true,
	maxAgeMs: true,
	version: true,
};

/** The fields of {@link CarryRuleSpec}: the short options, `rule` and `accepts`. */
const CARRY_RULE_SPEC_FIELDS: Readonly<Record<keyof CarryRuleSpec, true>> = {
	...CARRY_RULE_OPTION_FIELDS,
	rule: true,
	accepts: true,
};

/**
 * Throw for each own key of `declared` that `fields` does not name, even one whose value is undefined, so that a
 * removed option, or a {@link CarryRuleSpec} field among the short options, is never ignored. `form` names the
 * declaration's type in the error.
 */
function rejectUnknownCarryFields(declared: object, fields: Readonly<Record<string, true>>, form: string): void {
	for (const field of Reflect.ownKeys(declared)) {
		if (typeof field === "string" && Object.hasOwn(fields, field)) continue;
		throw new TypeError(
			`registerCarryRule: unknown option "${String(field)}" (${form} takes ${Object.keys(fields).join(", ")}); ` +
				"use registerSessionReducer for derived state",
		);
	}
}

/** How a resume record carries one entry ({@link carryOf}). */
export interface EntryCarry {
	readonly rule: CarryRule;
	/** The entry's kind, which a record over its size cap names. */
	readonly kind: string;
	/** For a newest rule, what one newest entry of the kind is kept for; `""` for one. */
	readonly key: string;
	/** For a newest rule whose entry stands for several keys: each of them ({@link key} is the first). */
	readonly keys?: readonly string[];
	/** Unix ms the entry stays in force until: it is carried only while that is later than the compaction. */
	readonly until?: number;
}

/** A function of the extension rule `rule` threw while a record was built: the record is left out. */
export class CarryRuleError extends Error {
	constructor(
		readonly rule: string,
		readonly part: "accepts" | "key",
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
 * A rule an extension's declaration becomes: `takes` tells an entry the kind's readers take from one they pass over
 * (carried as `none`), `key` gives the value (or the values) a newest rule keeps one entry for, and `until` as in
 * {@link EntryCarry}.
 */
interface CarrySpec {
	readonly rule: CarryRule;
	readonly takes?: (entry: SessionEntry) => boolean;
	readonly key?: (entry: SessionEntry) => unknown;
	readonly until?: (entry: SessionEntry) => number | undefined;
}

const NONE: CarrySpec = { rule: "none" };
const ALL: CarrySpec = { rule: "all" };

/** A `data` field of a `custom` entry, or a `details` field of a `custom_message`. */
function payloadField(entry: SessionEntry, field: string): unknown {
	const payload = entry.type === "custom" ? entry.data : entry.type === "custom_message" ? entry.details : undefined;
	return isRecord(payload) ? payload[field] : undefined;
}

let coreCarryTypes: ReadonlySet<string> | undefined;

/**
 * The `customType`s the core writes. Their readers are session reducers (`core-reducers.ts`), or read only the
 * entries from the cut on, or load the whole session: the record stores those reducers' states, and no reader reads a
 * copy, so it copies none of their entries, and no extension declares a rule for them. A core type left out of this
 * list would be copied wherever it lies, as a type of an extension's that declares no rule is, and grow every later
 * record by each such entry. Any entry that is not a `custom` entry, a `custom_message` or a tool result is copied by
 * no rule either.
 */
function coreCarryCustomTypes(): ReadonlySet<string> {
	// Built at the first lookup, as the cold-kind table is: the modules that
	// define these types can still be loading when this one loads.
	coreCarryTypes ??= new Set([
		USER_TODO_EDIT_CUSTOM_TYPE,
		TODO_HUD_STATE_CUSTOM_TYPE,
		SESSION_EXIT_CUSTOM_TYPE,
		GOAL_COMPLETED_CUSTOM_TYPE,
		REWIND_REPORT_MESSAGE_TYPE,
		MODEL_CANDIDATES_ENTRY_TYPE,
		"provider-fallbacks",
		"provider-image-drop",
		"session-transfer",
		"session-stop-continuation",
		"model-cooldown",
		"model_mention",
		CONTEXT_NOTES_ENTRY_TYPE,
		DATE_CWD_REMINDER_CUSTOM_TYPE,
		"system-prompt",
		"system-prompt-digest",
		"tool-definitions",
		"tool-definitions-digest",
		"system-prompt-hold",
		"system-prompt-hold-end",
		"system-prompt-held-settings",
		"hindsight_retain",
		"hindsight_append",
		"hindsight_retain_pending",
		"hindsight_append_pending",
		// `core.memory-transcript` folds each Mnemopi retain cursor into its state (`mnemopiCursors`).
		"mnemopi_retain_cursor",
		MEMORY_RECALL_ENTRY_TYPE,
		MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
		MEMORY_RECALL_MESSAGE_TYPE,
		PATCH_RECORD_CUSTOM_TYPE,
		TOOL_RESULT_PRUNE_CUSTOM_TYPE,
		TOOL_EXECUTION_START_CUSTOM_TYPE,
		"plan-reference-prompt",
		// Results, notices and reminders the host writes into the conversation, and its own records.
		"accepted-terminal-empty-stop",
		"additional-tools",
		"advisor",
		"anthropic-usage-wrap-up",
		"async-result",
		"autolearn-nudge",
		"autoresearch-resume",
		"background-tan-dispatch",
		"checkpoint-active-reminder",
		"cleanse",
		"cleanse_discovery",
		"cleanse_dispatch",
		"cleanse_follow_up",
		"collab-entry-too-large",
		"collab-prompt",
		"continue-reminder",
		"eager-task-prelude",
		"eager-todo-prelude",
		"eval-agent-job",
		"eval-prelude-notice",
		"eval-state-context",
		"experimental-context-notes-reminder",
		"foreign_session_import",
		"gemini-tool-call-reminder",
		"goal-budget-limit",
		"goal-continuation",
		"goal-mode-context",
		"image-attachment-description",
		"instruction-section-notice",
		"interrupted-thinking",
		"irc:incoming",
		"irc:relay",
		"irc:workpool",
		"launch-completion",
		"live-delegation",
		"lsp-late-diagnostic",
		"mid-run-todo-nudge",
		"model-fallback-notice",
		"openai-responses-prefix",
		"per-call-model-notice",
		"plan-mode-context",
		"plan-mode-reference",
		"plan-yolo-handoff",
		"prewalk-checklist",
		"prewalk-continue",
		"prewalk-plan",
		"resolve-reminder",
		"resume-position",
		"retry-replaced-turn",
		"session-persistence-error",
		"settings-notice",
		"skill-notice",
		"skill-prompt",
		"skillful-notice",
		"source_session_init",
		"streaming-edit-recovery",
		"subagent-irc-roster",
		"system-prompt-change",
		"task-launch-discarded",
		"thinking-loop-redirect",
		"todo-error-reminder",
		"tool-call-loop-redirect",
		"tool-roster-notice",
		"ttsr-injection",
		"unavailable-custom-tools",
		"vibe-mode-context",
		"vibe-session-lifecycle",
		"xdev-mount-notice",
	]);
	return coreCarryTypes;
}

let coreCarryTypesDigest: string | undefined;

/** A digest of the `customType`s the core writes and copies into no record ({@link coreCarryCustomTypes}). */
export function coreCarryDigest(): string {
	coreCarryTypesDigest ??= Bun.hash(JSON.stringify([...coreCarryCustomTypes()].sort())).toString(16);
	return coreCarryTypesDigest;
}

/** Carry rules extensions declared for their own `customType`s and tools ({@link registerCarryRule}). */
const registeredCarryRules = new Map<string, CarryRuleSpec>();
/** The module hash of the extension that declared each rule, where its loader gave one. */
const registeredModuleHashes = new Map<string, string>();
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
 * built on ({@link carryRulesDigest}). `moduleHash` identifies the bytes of the declaring extension's module:
 * a record built under another hash is not read, whatever its functions' source text. Throws for a rule
 * that is none of them, for an option its form does not declare (`rule` and `accepts` belong to a
 * {@link CarryRuleSpec}, not to the short options), for options of another shape, and for a type the core
 * writes, which keeps the core's rule.
 */
export function registerCarryRule(
	name: string,
	rule: CarryRule | CarryRuleSpec,
	options: CarryRuleOptions = {},
	moduleHash?: string,
): void {
	if (options === null) throw new TypeError("registerCarryRule: CarryRuleOptions must not be null");
	rejectUnknownCarryFields(options, CARRY_RULE_OPTION_FIELDS, "CarryRuleOptions");
	if (typeof rule !== "string") rejectUnknownCarryFields(rule, CARRY_RULE_SPEC_FIELDS, "CarryRuleSpec");
	const spec: CarryRuleSpec = typeof rule === "string" ? { ...options, rule } : rule;
	if (!Object.hasOwn(CARRY_RULES, spec.rule)) {
		throw new TypeError(`registerCarryRule: "${spec.rule}" is not one of ${Object.keys(CARRY_RULES).join(", ")}`);
	}
	const { key, untilField, maxAgeMs, version, accepts } = spec;
	if (
		(key !== undefined && typeof key !== "function" && (typeof key !== "string" || key === "")) ||
		(untilField !== undefined && (typeof untilField !== "string" || untilField === "")) ||
		(maxAgeMs !== undefined && !(typeof maxAgeMs === "number" && maxAgeMs > 0 && Number.isFinite(maxAgeMs))) ||
		(version !== undefined && !(Number.isFinite(version) || (typeof version === "string" && version !== ""))) ||
		(accepts !== undefined && typeof accepts !== "function")
	) {
		throw new TypeError(
			"registerCarryRule: `key` must be a field name or a function, `untilField` a field name, `maxAgeMs` a " +
				"positive number, `version` a number or a string, and `accepts` a function",
		);
	}
	if (coreCarryCustomTypes().has(name)) {
		throw new Error(`registerCarryRule: "${name}" is a core entry type, whose carry rule is fixed`);
	}
	registeredCarryRules.set(name, { rule: spec.rule, key, untilField, maxAgeMs, version, accepts });
	if (moduleHash === undefined) registeredModuleHashes.delete(name);
	else registeredModuleHashes.set(name, moduleHash);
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
 * each rule's `version` and the module hash of the extension that declared it, and of the tools whose results are carried
 * for their `onSession` ({@link noteSessionReadingTool}): a record holds the digest it was built under, and a later
 * record builds on it, and a reader reads it, only under the same rules.
 */
export function carryRulesDigest(): string {
	registeredRulesDigest ??= Bun.hash(
		JSON.stringify(
			[
				[...registeredCarryRules].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				[...sessionReadingTools].sort(),
				[...registeredModuleHashes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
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

/** The kind of `entry`, and the rule an extension declared for it, with the name it declared it under. */
function carryRuleOf(entry: SessionEntry): { kind: string; spec?: CarrySpec; declared?: CarryRuleSpec; name?: string } {
	if (entry.type === "message") {
		const message = entry.message;
		if (message.role !== "toolResult") return { kind: entry.type };
		const name = message.toolName;
		const declared = registeredCarryRules.get(name);
		if (declared) return { kind: `toolResult:${name}`, declared, name };
		return { kind: `toolResult:${name}`, spec: sessionReadingTools.has(name) ? ALL : undefined };
	}
	if (entry.type === "custom" || entry.type === "custom_message") {
		const kind = `${entry.type}:${entry.customType}`;
		if (coreCarryCustomTypes().has(entry.customType)) return { kind, spec: NONE };
		const declared = registeredCarryRules.get(entry.customType);
		return declared ? { kind, declared, name: entry.customType } : { kind, spec: ALL };
	}
	return { kind: entry.type };
}

/** The kind a record over its size cap, or a warning, names `entry` by ({@link EntryCarry.kind}); calls no extension's function. */
export function carryKindOf(entry: SessionEntry): string {
	return carryRuleOf(entry).kind;
}

/**
 * The rule `entry`'s kind is carried under, before the rule's `accepts`, its keys or its expiry decide the entry
 * itself: `none` for a kind no rule carries. Calls no extension's function.
 */
export function carryKindRuleOf(entry: SessionEntry): CarryRule {
	const { declared, spec } = carryRuleOf(entry);
	return declared?.rule ?? spec?.rule ?? "none";
}

const NO_CONTEXT: CarryContext = { sessionId: "", now: 0 };

/**
 * How a compaction's resume record carries `entry`, for the record `context` describes: a `custom` entry or
 * `custom_message` of a type an extension declared a rule for ({@link registerCarryRule}), or a result of a tool it
 * declared one for, by that rule; one of a type neither the core's reducers serve nor an extension names, wherever it
 * lies, and so a result of a tool whose `onSession` reads the session and that declares no rule; any other entry not
 * at all, as the core's readers are session reducers whose states the record stores. An extension's function that
 * throws throws a {@link CarryRuleError}.
 */
export function carryOf(entry: SessionEntry, context: CarryContext = NO_CONTEXT): EntryCarry {
	const rule = carryRuleOf(entry);
	const { kind, declared, name } = rule;
	const spec = declared ? registeredSpec(name!, declared, context) : rule.spec;
	if (!spec || spec.rule === "none") return { rule: "none", kind, key: "" };
	if (spec.takes && !spec.takes(entry)) return { rule: "none", kind, key: "" };
	const keyed = spec.key?.(entry);
	const keys = Array.isArray(keyed) ? keyed.map(String) : undefined;
	if (keys?.length === 0) return { rule: "none", kind, key: "" };
	return { rule: spec.rule, kind, key: keys ? keys[0]! : String(keyed ?? ""), keys, until: spec.until?.(entry) };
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
