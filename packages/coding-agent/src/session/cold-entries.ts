/**
 * Older entry bodies out of memory: cold entries, whose records live in a
 * {@link ColdEntryStore} (`cold-entry-store.ts`), on disk or compressed in
 * memory where no store file can be used.
 *
 * Which entries go cold is the policy of `cold-entry-policy.ts`
 * (`coldBoundary`). A cold entry is the same object, converted in place,
 * whose small values stay data properties and whose large values become
 * enumerable accessors that read the entry's record back from its store.
 * A cold message keeps as
 * data only the small values of the fields that readers walking the whole
 * branch on every turn read ({@link MESSAGE_FIELDS_KEPT_WHILE_SMALL}); its
 * other fields are accessors whatever their size. A cold to-do edit or tool
 * start marker keeps as data only its tree fields, `customType` and a small
 * `runtime` (`ColdKind.coreCustom`). `JSON.stringify`, spread and
 * `structuredClone` still see every field. A read returns a deep-frozen value,
 * so a place that writes into a nested value of a cold body fails with a
 * `TypeError` instead of losing the write; assigning a field the store keeps
 * (`message.content = …`) first makes the whole entry whole again
 * ({@link hydrateColdEntry}). `entry.message` stays a data field holding the
 * same message object ({@link currentColdMessage}). A direct write to it makes
 * nothing whole: the entry's marks then answer for nothing (`marksAnswerForMessage`
 * in `cold-message.ts`), and the cold message the write took out keeps reading
 * its record ({@link COLD_LEFT_RECORD}).
 *
 * Accessor functions are shared per field name and find their entry's record
 * through a symbol-keyed property, so a cold entry costs no closure.
 */
import { isProxy } from "node:util/types";
import { beginLoopDelegate, endLoopDelegate, isBunTestRuntime, isRecord, stringifyJson } from "@oh-my-pi/pi-utils";
import { TOOL_COMMAND_TRANSPORT_TOOLS } from "../tools/tool-commands";
import { BLOB_PREFIX, isBlobRef } from "./blob-store";
import { semanticToolResult } from "./checkpoint-entries";
import {
	admitColdMessageProxy,
	approvedPlanFileOf,
	COLD_APPROVED_PLAN_FILE,
	COLD_CACHE_TOKENS,
	COLD_CHECKPOINT_TOOL,
	COLD_ENTRY_MARKS,
	COLD_MARKS_AGAIN,
	COLD_EVAL_CALL,
	COLD_LIVE_VOICE_SCOPE,
	COLD_OPENS_USER_TURN,
	COLD_OWN_RECORD,
	COLD_OWNER,
	COLD_ROLLOVER_REQUEST,
	COLD_SHELL_RECORD,
	COLD_TOOL_CALLS,
	COLD_TOOL_START,
	COLD_TOOL_START_DETAIL,
	COLD_TOOL_START_NAME,
	type ColdEntryMarkSlots,
	type ColdMarksAgainSlots,
	type ColdMessageSlots,
	type ColdToolCall,
	type ColdToolStart,
	currentColdMessage,
	customMessageOpensUserTurn,
	dropColdMarks,
	isEvalActivityEntry,
	ownedColdMessage,
	packColdCacheTokens,
	packColdToolCalls,
	packColdToolStartDetail,
	releaseColdMessageProxy,
} from "./cold-message";
import { belongsCold, type ColdBoundary, coldKindOf } from "./cold-entry-policy";
import type { ColdEntryStore, ColdRecord } from "./cold-entry-store";
import { CONTEXT_NOTES_ENTRY_TYPE, contextNotesDataIsValid } from "./context-notes";
import type { EntryPatchTargets } from "./entry-patches";
import {
	readToolExecutionStart,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	type ToolExecutionStartData,
} from "./exit-diagnostics";
import { forgetConvertMemo } from "./messages";
import { customMessageLiveVoiceScope, isRolloverRequestEntry } from "./session-context";
import { type FileEntry, type SessionEntry, todoSnapshotPhases, USER_TODO_EDIT_CUSTOM_TYPE } from "./session-entries";
import { repairTruncatedSnapcompactFrames } from "./session-loader";
import { entryRecordText, loadedEntryRecordText } from "./session-persistence";

/** Reads and writes of records here run for the code that called them: `ui.loop-blocked` names that code too. */
const loopDelegate = beginLoopDelegate();

/**
 * A string value of a cold entry stays in memory up to this many UTF-16 units:
 * ids, roles, stop reasons and most providers, models, tool names and call ids
 * fit. A message's identity strings stay whatever their length
 * ({@link MESSAGE_IDENTITY_FIELDS}).
 */
export const COLD_STRING_MAX_UNITS = 64;
/**
 * An object or array value of a cold entry stays in memory while its JSON
 * text fits in this many bytes: a message's `usage` (at most 279 bytes in a
 * long measured session) fits, as do small tool and card details.
 */
export const COLD_JSON_MAX_BYTES = 320;
/**
 * An assistant turn's tool calls mark (`COLD_TOOL_CALLS` in `cold-message.ts`)
 * stays in memory on its cold entry while its JSON text, each call's `type`,
 * `id` and `name` and each other block of the turn's `content` counted as
 * null, fits in this many bytes. The calls' arguments are never in it, so a
 * call that carries a file's text gets a mark as small as one running `ls`.
 * The bound keeps each count of the packed mark within one UTF-16 unit.
 */
export const COLD_TOOL_CALLS_MAX_BYTES = 1024;
/**
 * A tool start marker's start, without its `args`, stays in memory on its
 * cold entry (`COLD_TOOL_START` in `cold-message.ts`) while its JSON text fits
 * in this many bytes: a start whose intent carries long text does not, and
 * its readers read the marker's record back. The bound keeps each count of
 * the packed mark within one UTF-16 unit.
 */
export const COLD_TOOL_START_MAX_BYTES = 1024;

/** Fields that always stay data: the tree structure every walk reads. */
const ENTRY_FIELDS_IN_MEMORY: ReadonlySet<string> = new Set(["type", "id", "parentId", "timestamp", "activeLeafId"]);
/** The fields of a cold entry of a `ColdKind.coreCustom` type (cold-entry-policy.ts) that stay data. */
const CORE_CUSTOM_FIELDS_IN_MEMORY: ReadonlySet<string> = new Set([...ENTRY_FIELDS_IN_MEMORY, "customType"]);
/** The fields of a cold entry of a `ColdKind.coreCustom` type (cold-entry-policy.ts) that stay data while small. */
const CORE_CUSTOM_FIELDS_KEPT_WHILE_SMALL: ReadonlySet<string> = new Set(["runtime"]);
const MESSAGE_FIELDS_IN_MEMORY: ReadonlySet<string> = new Set(["role"]);
/**
 * The fields of a cold message that stay data while small: those that readers
 * walking the whole branch read of every message. The check whether a new
 * message is persisted already keys every message on the branch again after
 * each entry that is not a message (every tool call appends a start marker)
 * by `timestamp`, `provider`, `model`, `responseId`, `stopReason`,
 * `toolCallId`, `toolName` and `attribution`; the prompt cache scan of a new
 * branch view reads `stopReason`, and of `usage` only the two counters a mark
 * keeps (`COLD_CACHE_TOKENS` in `cold-message.ts`); the to-do restore `toolName`
 * and `isError`; the retry checks that find a failed reply `errorMessage`;
 * the prune passes that run at the end of every turn read `prunedAt`
 * (`collectSupersededResults` and `collectUselessResults`) and `useless`
 * (`collectUselessResults`) of the results from the latest compaction's
 * boundary on (that compaction itself when it kept no entry), which is the
 * whole branch when the boundary is not on it; `api`, `customType` and
 * `display` tell extensions what a message is. The strings of
 * {@link MESSAGE_IDENTITY_FIELDS} stay data whatever their length.
 */
const MESSAGE_FIELDS_KEPT_WHILE_SMALL: ReadonlySet<string> = new Set([
	"timestamp",
	"stopReason",
	"toolCallId",
	"toolName",
	"isError",
	"provider",
	"model",
	"api",
	"responseId",
	"customType",
	"display",
	"attribution",
	"errorMessage",
	"prunedAt",
	"useless",
]);
/**
 * The fields of {@link MESSAGE_FIELDS_KEPT_WHILE_SMALL} that name what a
 * message is and whom it answers: a string value of one stays data whatever
 * its length. They are bounded identifiers a provider or a tool assigns, not
 * bodies a turn writes, and the per-turn readers key every message on the
 * branch by them, so one behind an accessor reads that message's record back
 * from the store on every turn: an OpenAI Responses tool call id is its
 * `call_id` and item id joined (81 characters), and a Bedrock application
 * inference profile ARN as a model id runs past 64 too.
 */
const MESSAGE_IDENTITY_FIELDS: ReadonlySet<string> = new Set([
	"toolCallId",
	"responseId",
	"provider",
	"model",
	"api",
	"toolName",
	"customType",
]);

// A record's location is kept as three hidden values on the entry (no object
// per entry); copies of a cold entry carry the same three.
const COLD_STORE = Symbol("omp.coldStore");
const COLD_OFFSET = Symbol("omp.coldOffset");
const COLD_LENGTH = Symbol("omp.coldLength");
/** On an entry made whole again: the record it had, which it takes back if it goes cold unchanged. */
const COLD_FORMER = Symbol("omp.coldFormer");
/**
 * On a `message` entry made whole while its `message` field held no cold message of its own, as after a direct write
 * to the field: the record the cold message the write took out reads ({@link messageRecordOf}), kept until that
 * message is made whole. The entry can go cold again; each cold message it then holds keeps its own record
 * ({@link COLD_OWN_RECORD}), so the two read apart.
 */
const COLD_LEFT_RECORD = Symbol("omp.coldLeftRecord");
interface ColdMessageRecordSlots {
	[COLD_OWN_RECORD]?: ColdRecord;
}

/**
 * Under test, a cold entry refuses a direct write to a field its marks are derived from while that field stays plain
 * data on it: such a write leaves the marks and every cache of the entry stale, since only the announcing APIs
 * (`updateEntryBody`, `patchEntries`, which make the entry whole first) reach the entry indexes. A product write
 * that bypasses them then fails the test that runs it, whatever a census of writes lists. A write to a stored field
 * goes through its accessor, which makes the entry whole.
 */
const REFUSES_MARK_FIELD_WRITES = isBunTestRuntime();
/** The entry fields each kind's marks read, `type` for every kind. */
const ENTRY_MARK_FIELDS: Readonly<Record<string, readonly string[]>> = {
	custom_message: ["type", "customType", "content", "display", "details", "attribution", "excludeFromContext"],
	mode_change: ["type", "mode", "data"],
	custom: ["type", "customType", "data"],
	message: ["type", "message"],
};
/** The message fields the marks of a message entry read. */
const MESSAGE_MARK_FIELDS: readonly string[] = ["role", "customType", "attribution", "details"];

/**
 * Make each of `keys` that is a writable data field of `target` refuse an assignment, and freeze its plain nested
 * values (objects and arrays) all the way down: a write inside a `details` or `data` value is a write to the entry.
 * The entry's `message` is left to {@link MESSAGE_MARK_FIELDS}: freezing it would fix its accessors in place.
 */
function refuseWrites(target: object, keys: readonly string[]): void {
	for (const key of keys) {
		const field = Object.getOwnPropertyDescriptor(target, key);
		if (!field || !("value" in field) || !field.writable || !field.configurable) continue;
		if (key !== "message") deepFreezePlain(field.value);
		Object.defineProperty(target, key, { writable: false });
	}
}

/** Freeze `value` and every plain object (null-prototype records included) and array it holds, below frozen ones too. */
function deepFreezePlain(value: unknown): void {
	const visited = new Set<object>();
	const pending = [value];
	while (pending.length > 0) {
		const next = pending.pop();
		if (typeof next !== "object" || next === null || visited.has(next)) continue;
		const prototype: unknown = Object.getPrototypeOf(next);
		if (!Array.isArray(next) && prototype !== Object.prototype && prototype !== null) continue;
		visited.add(next);
		Object.freeze(next);
		for (const child of Object.values(next)) pending.push(child);
	}
}

/**
 * Take back {@link refuseWrites} from every data field of `target`; a frozen nested value becomes an unfrozen copy,
 * since a freeze cannot be undone.
 */
function allowWrites(target: object): void {
	for (const key of Object.keys(target)) {
		const field = Object.getOwnPropertyDescriptor(target, key);
		if (!field || !("value" in field) || field.writable || !field.configurable) continue;
		const value: unknown = field.value;
		setOwnField(
			target,
			key,
			typeof value === "object" && value !== null && Object.isFrozen(value) ? structuredClone(value) : value,
		);
	}
}

/** {@link REFUSES_MARK_FIELD_WRITES} for cold `entry` and its message (a cold message's accessor reads no record). */
function refuseMarkFieldWrites(entry: object): void {
	refuseWrites(entry, ENTRY_MARK_FIELDS[(entry as { type?: string }).type ?? ""] ?? ["type"]);
	const message: unknown = Reflect.get(entry, "message");
	if (isRecord(message)) refuseWrites(message, MESSAGE_MARK_FIELDS);
}

/** {@link allowWrites} for `entry`, made whole, and its message. */
function allowMarkFieldWrites(entry: object): void {
	allowWrites(entry);
	const message: unknown = Reflect.get(entry, "message");
	if (isRecord(message)) allowWrites(message);
}

interface ColdEntrySlots {
	[COLD_STORE]?: ColdEntryStore;
	[COLD_OFFSET]?: number;
	[COLD_LENGTH]?: number;
	[COLD_FORMER]?: ColdRecord;
	[COLD_LEFT_RECORD]?: ColdRecord;
	[COLD_SHELL_RECORD]?: ColdRecord;
}

function recordOf(entry: object): ColdRecord | undefined {
	const slots: ColdEntrySlots = entry;
	const store = slots[COLD_STORE];
	if (!store) return undefined;
	return { store, offset: slots[COLD_OFFSET] ?? 0, length: slots[COLD_LENGTH] ?? 0 };
}

function setHiddenSlot(target: object, key: symbol, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: false, configurable: true });
}

function setRecordSlots(target: object, record: ColdRecord): void {
	setHiddenSlot(target, COLD_STORE, record.store);
	setHiddenSlot(target, COLD_OFFSET, record.offset);
	setHiddenSlot(target, COLD_LENGTH, record.length);
}

/** Whether `entry` keeps values in a {@link ColdEntryStore}. */
export function isColdEntry(entry: object): boolean {
	const slots: ColdEntrySlots = entry;
	return slots[COLD_STORE] !== undefined;
}

/** Sizes {@link entryUnitsWhole} measured, each with the {@link measuredGeneration} it was measured in. */
const measuredUnits = new WeakMap<object, { readonly generation: number; readonly units: number }>();
/**
 * Moves when any whole entry may have changed ({@link forgetEntryUnits} with none named): each is measured again. A
 * cold entry keeps the size it was measured at whole, since a change to it makes it whole first and names it.
 */
let measuredGeneration = 0;
/** Cold entries whose record holds a blob reference, which a read resolves to its data ({@link convertToColdEntry}). */
const recordsHoldBlobs = new WeakSet<object>();

/**
 * A lower bound of `entry`'s size whole, its images as a read resolved them: what keeping it whole costs, in UTF-16
 * units of its JSON text as it stands in memory. The walk stops once past `limit` and returns a value over it. A
 * whole entry is measured once and keeps its size until {@link forgetEntryUnits} names it. A cold entry answers the
 * size it had whole when it went cold; with no current size then, the bytes of its record, or a value over `limit`
 * where the record holds a blob reference, whose data the record leaves out.
 */
export function entryUnitsWhole(entry: object, limit: number): number {
	const slots: ColdEntrySlots = entry;
	const cold = slots[COLD_STORE] !== undefined;
	const measured = measuredUnits.get(entry);
	if (measured && (cold || measured.generation === measuredGeneration)) return measured.units;
	if (cold) return recordsHoldBlobs.has(entry) ? limit + 1 : (slots[COLD_LENGTH] ?? 0);
	const units = jsonUnitsPast(entry, limit);
	measuredUnits.set(entry, { generation: measuredGeneration, units });
	return units;
}

/** Measure `entry` again at the next {@link entryUnitsWhole}, or every whole entry when none is named: it changed. */
export function forgetEntryUnits(entry?: object): void {
	if (entry === undefined) measuredGeneration++;
	else measuredUnits.delete(entry);
}

/**
 * A lower bound of `value`'s JSON text in UTF-16 units, as {@link jsonFits} counts it, which stops once past `limit`.
 * Reads only own enumerable fields, as a serialization would.
 */
function jsonUnitsPast(value: object, limit: number): number {
	let units = 0;
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "string") units += item.length + 2;
		else if (typeof item === "number" || typeof item === "boolean" || item === null) units += 1;
		else if (Array.isArray(item)) {
			units += item.length + 1;
			if (units > limit) return units;
			for (const element of item) pending.push(element);
		} else if (typeof item === "object") {
			units += 1;
			for (const key in item) {
				if (!Object.hasOwn(item, key)) continue;
				const child: unknown = Reflect.get(item, key);
				if (child === undefined || typeof child === "function") continue;
				units += key.length + 3;
				if (units > limit) return units;
				pending.push(child);
			}
		}
		if (units > limit) return units;
	}
	return units;
}

/** The materialized record of cold `entry`, shared and frozen. */
function materializedRecordOf(entry: object): Readonly<Record<string, unknown>> {
	const record = recordOf(entry);
	if (!record) throw new Error("A cold session entry lost its record.");
	return record.store.materialize(record);
}

function ownerOf(message: object): object {
	const slots: ColdMessageSlots = message;
	const owner = slots[COLD_OWNER];
	if (!owner) throw new Error("A cold session message lost its entry.");
	return owner;
}

/**
 * The record cold `message` reads: its own where it keeps one ({@link COLD_OWN_RECORD}); else the record a direct write
 * left on its owner ({@link COLD_LEFT_RECORD}), which only the message that write took out reads, as every message
 * that went cold after it keeps its own; else its owner's, the record the message went cold over, also when a direct
 * write took it out of the owner's field while the owner stays cold.
 */
function messageRecordOf(message: object): ColdRecord {
	const own: ColdMessageRecordSlots = message;
	const owner: ColdEntrySlots = ownerOf(message);
	const record = own[COLD_OWN_RECORD] ?? owner[COLD_LEFT_RECORD] ?? recordOf(owner);
	if (!record) throw new Error("A cold session entry lost its record.");
	return record;
}

/**
 * Make cold `message` whole, alone, as {@link hydrateColdEntry} makes its owner's message: for a message a direct write
 * took out of its owner's `message` field, which a write to the owner can no longer reach. Its image data are read
 * back from the blob store unless `resolveBlobs` is false.
 */
function hydrateLeftMessage(message: object, resolveBlobs = true): void {
	const record = messageRecordOf(message);
	const parsed = record.store.parse(record, resolveBlobs).message;
	if (isRecord(parsed)) restoreFields(message, parsed, messageFieldAccessors);
	// The record a write left on the owner is read by the one message that keeps no record of its own. A message that
	// keeps one can hold the same record, which an entry going cold unchanged takes back, without reading that slot.
	const owner: ColdEntrySlots = ownerOf(message);
	const slots: ColdMessageSlots & ColdMessageRecordSlots = message;
	if (!slots[COLD_OWN_RECORD]) delete owner[COLD_LEFT_RECORD];
	delete slots[COLD_OWNER];
	delete slots[COLD_OWN_RECORD];
	releaseColdMessageProxy(message);
	if (REFUSES_MARK_FIELD_WRITES) allowWrites(message);
}

const entryFieldAccessors = new Map<string, PropertyDescriptor>();
const messageFieldAccessors = new Map<string, PropertyDescriptor>();

function entryFieldAccessor(key: string): PropertyDescriptor {
	let accessor = entryFieldAccessors.get(key);
	if (!accessor) {
		accessor = {
			get(this: object): unknown {
				return materializedRecordOf(this)[key];
			},
			set(this: object, value: unknown): void {
				hydrateColdEntry(this);
				Reflect.set(this, key, value);
			},
			enumerable: true,
			configurable: true,
		};
		entryFieldAccessors.set(key, accessor);
	}
	return accessor;
}

function messageFieldAccessor(key: string): PropertyDescriptor {
	let accessor = messageFieldAccessors.get(key);
	if (!accessor) {
		accessor = {
			get(this: object): unknown {
				const record = messageRecordOf(this);
				const message = record.store.materialize(record).message;
				return typeof message === "object" && message !== null ? Reflect.get(message, key) : undefined;
			},
			set(this: object, value: unknown): void {
				// The message its owner holds is made whole with the owner; one a write took out of the field, alone.
				const owner = ownerOf(this);
				if (currentColdMessage(owner) !== this || !hydrateColdEntry(owner)) hydrateLeftMessage(this);
				Reflect.set(this, key, value);
			},
			enumerable: true,
			configurable: true,
		};
		messageFieldAccessors.set(key, accessor);
	}
	return accessor;
}

function isAccessorFrom(target: object, key: string, accessors: ReadonlyMap<string, PropertyDescriptor>): boolean {
	const getter = Object.getOwnPropertyDescriptor(target, key)?.get;
	return getter !== undefined && getter === accessors.get(key)?.get;
}

/**
 * Fields of `holder` a cold entry reads back from the store, in key order:
 * every one not in `inMemory` that is too large to keep, and every one not in
 * `whileSmall` whatever its size (with `whileSmall` undefined, any field stays
 * while small). A string of a field in `identities` stays whatever its length.
 */
function coldFields(
	holder: Record<string, unknown>,
	inMemory: ReadonlySet<string>,
	whileSmall: ReadonlySet<string> | undefined,
	identities?: ReadonlySet<string>,
): string[] {
	const keys: string[] = [];
	for (const key of Object.keys(holder)) {
		if (inMemory.has(key)) continue;
		const value = holder[key];
		if (identities?.has(key) && typeof value === "string" && !isBlobRef(value)) continue;
		if ((whileSmall && !whileSmall.has(key)) || !staysInMemory(value)) keys.push(key);
	}
	return keys;
}

/**
 * Whether a value of a cold entry stays a data property. A value holding a
 * blob reference never does: only a read through the store resolves it.
 */
function staysInMemory(value: unknown): boolean {
	if (typeof value === "string") return value.length <= COLD_STRING_MAX_UNITS && !isBlobRef(value);
	if (typeof value !== "object" || value === null) return true;
	return jsonFits(value, COLD_JSON_MAX_BYTES);
}

/**
 * Whether `value`'s JSON text fits in `limit` UTF-8 bytes and holds no blob
 * reference. A walk that counts each UTF-16 unit as one byte bounds the text
 * from below and stops as soon as it passes the limit, so a large value is
 * rejected without serializing it.
 */
function jsonFits(value: object, limit: number): boolean {
	let lowerBound = 0;
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "string") {
			if (isBlobRef(item)) return false;
			lowerBound += item.length + 2;
		} else if (typeof item === "number" || typeof item === "boolean" || item === null) lowerBound += 1;
		else if (Array.isArray(item)) {
			lowerBound += item.length + 1;
			if (lowerBound > limit) return false;
			for (const element of item) pending.push(element);
		} else if (typeof item === "object") {
			lowerBound += 1;
			for (const key in item) {
				if (!Object.hasOwn(item, key)) continue;
				const child: unknown = Reflect.get(item, key);
				if (child === undefined || typeof child === "function") continue;
				lowerBound += key.length + 3;
				pending.push(child);
			}
		}
		if (lowerBound > limit) return false;
	}
	const text = stringifyJson(value);
	return text === undefined || Buffer.byteLength(text, "utf8") <= limit;
}

/**
 * The tree fields the marks' answers do not depend on: a mark may be recorded whatever their values, while each is a
 * data property, `timestamp` a string or a number. The computation of a custom message's answers reads `timestamp` to
 * date the message it restores (`customMessageEntryMessage`), which never throws for such a value and does not change
 * the answers.
 */
const FIELDS_ANSWERS_IGNORE: ReadonlySet<string> = new Set(["id", "parentId", "timestamp", "activeLeafId"]);

interface PlainDataAllowance {
	left: number;
}

function spend(out: PlainDataAllowance, units: number): boolean {
	out.left -= units;
	return out.left >= 0;
}

/** Whether `value` is no proxy and its prototype is `Object.prototype` or none. */
function isPlainObject(value: object): boolean {
	if (isProxy(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/**
 * The length of `JSON.stringify(text)` in UTF-16 units, counted without building the string: deciding a mark only
 * measures the text, once for each field of each entry going cold.
 */
export function quotedJsonLength(text: string): number {
	let length = text.length + 2;
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		if (unit < 0x20) length += unit >= 0x08 && unit <= 0x0d && unit !== 0x0b ? 1 : 5;
		else if (unit === 0x22 || unit === 0x5c) length += 1;
		else if (unit < 0xd800 || unit > 0xdfff) continue;
		else if (unit < 0xdc00 && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) index++;
		else length += 5;
	}
	return length;
}

/**
 * Counts `item`'s text against `out` while `item` is plain data: a string, a finite number, a boolean, null, undefined,
 * an array (no proxy, `Array.prototype`, no hole, no other own property) or an object (no proxy, `Object.prototype`
 * or none, no `toJSON`) whose own properties all are enumerable data properties with string keys, each value plain
 * data. The text is the JSON text but for undefined, counted as `undefined`: a session stamps each entry it writes with
 * a `runtime` whose unset `label` is undefined. False for anything else, and as soon as the text would pass `out.left`.
 * A proxy is refused before anything of it is read. Each own key is counted against the allowance before its property
 * is read, and either counts toward the text or rejects the value, so the walk reads no property past the allowance
 * and calls no getter and no `toJSON`; listing an object's own keys still costs their number.
 */
function measurePlainData(item: unknown, out: PlainDataAllowance): boolean {
	switch (typeof item) {
		case "string":
			return item.length + 2 <= out.left && spend(out, quotedJsonLength(item));
		case "number":
			return Number.isFinite(item) && spend(out, String(item).length);
		case "boolean":
		case "undefined":
			return spend(out, String(item).length);
		case "object":
			break;
		default:
			return false;
	}
	if (item === null) return spend(out, "null".length);
	if (Array.isArray(item)) {
		if (isProxy(item) || Object.getPrototypeOf(item) !== Array.prototype) return false;
		const length: number = item.length;
		// Its brackets and a unit for each element at least, before its keys are listed: `length` and one per index.
		if (length + 2 > out.left || Reflect.ownKeys(item).length !== length + 1 || !spend(out, 1)) return false;
		for (let index = 0; index < length; index++) {
			if (index > 0 && !spend(out, 1)) return false;
			const field = Reflect.getOwnPropertyDescriptor(item, String(index));
			if (!field?.enumerable || !("value" in field) || !measurePlainData(field.value, out)) return false;
		}
		return spend(out, 1);
	}
	if (!isPlainObject(item) || !spend(out, 1)) return false;
	let comma = 0;
	for (const key of Reflect.ownKeys(item)) {
		// The key's quotes, a colon and a value of a unit at least.
		if (typeof key !== "string" || key === "toJSON" || key.length + 4 > out.left) return false;
		const field = Reflect.getOwnPropertyDescriptor(item, key);
		if (!field?.enumerable || !("value" in field)) return false;
		if (!spend(out, comma + quotedJsonLength(key) + 1) || !measurePlainData(field.value, out)) return false;
		comma = 1;
	}
	return spend(out, 1);
}

/**
 * Whether the data field `field` named `name`, of an entry or a message going cold, is one a mark may be decided from:
 * plain data within {@link COLD_JSON_MAX_BYTES} ({@link measurePlainData}), or for a tree field
 * ({@link FIELDS_ANSWERS_IGNORE}) a data property.
 */
function fieldIsPlain(name: string, field: PropertyDescriptor): boolean {
	if (!("value" in field)) return false;
	const value: unknown = field.value;
	if (FIELDS_ANSWERS_IGNORE.has(name)) {
		return name !== "timestamp" || typeof value === "string" || typeof value === "number";
	}
	return measurePlainData(value, { left: COLD_JSON_MAX_BYTES });
}

/** The message a `message` entry going cold keeps in memory, and its fields about to become accessors. */
interface HeldMessage {
	readonly message: object;
	readonly storeBacked: readonly string[];
}

/**
 * Whether `holder`'s marks may be recorded as it goes cold, `storeBacked` its fields about to become accessors and
 * `held` the message it keeps in memory as its cold message: `holder`, and that message, is no proxy, its
 * prototype is `Object.prototype` or none, its own names are all enumerable, and each field the store does not take is
 * plain ({@link fieldIsPlain}). A mark decided while a getter, a proxy or a `toJSON` answered could differ from what the
 * record holds, and so from what a reader computes once the mark is dropped. A throw is a refusal. The fields the
 * store takes are read for the marks as the cold accessors read them ({@link recordHoldsAsWritten}).
 */
function marksMayBeRecorded(holder: object, storeBacked: readonly string[], held?: HeldMessage): boolean {
	try {
		if (!isPlainObject(holder)) return false;
		for (const name of Object.getOwnPropertyNames(holder)) {
			const field = Object.getOwnPropertyDescriptor(holder, name);
			if (!field?.enumerable) return false;
			if (storeBacked.includes(name)) continue;
			if (held && name === "message") {
				const message: unknown = "value" in field ? field.value : undefined;
				if (message !== held.message || !marksMayBeRecorded(held.message, held.storeBacked)) return false;
			} else if (!fieldIsPlain(name, field)) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * {@link marksMayBeRecorded} of a cold entry, for marks recorded again ({@link recordColdMarksAgain}), from descriptors
 * alone, so no getter or proxy trap runs: each field still the store's accessor counts as one the store took, and a
 * message object in its `message` field must be its own cold message ({@link currentColdMessage}).
 */
function marksMayBeRecordedAgain(entry: object): boolean {
	try {
		if (!isPlainObject(entry)) return false;
		const storeBacked = Object.getOwnPropertyNames(entry).filter(name =>
			isAccessorFrom(entry, name, entryFieldAccessors),
		);
		const shell = currentColdMessage(entry);
		if (!shell) return marksMayBeRecorded(entry, storeBacked);
		if (!isPlainObject(shell)) return false;
		const messageBacked = Object.getOwnPropertyNames(shell).filter(name =>
			isAccessorFrom(shell, name, messageFieldAccessors),
		);
		return marksMayBeRecorded(entry, [...storeBacked, "message"]) && marksMayBeRecorded(shell, messageBacked);
	} catch {
		return false;
	}
}

/** Whether `holder` has a property named `toJSON`, its own or along its prototypes, found from descriptors alone. */
function hasToJSON(holder: object): boolean {
	for (let at: object | null = holder; at !== null; at = Object.getPrototypeOf(at)) {
		if (isProxy(at) || Object.getOwnPropertyDescriptor(at, "toJSON") !== undefined) return true;
	}
	return false;
}

/**
 * Whether `value` is data its JSON text gives back unchanged: a string, a boolean, null, a finite number
 * other than -0, an array (no proxy, `Array.prototype`, no hole, no other own property) of such values, or an object
 * (no proxy, `Object.prototype`, as JSON gives every object it reads) whose own properties all are enumerable data
 * properties with string keys, each such a value, while no `toJSON` is found on either prototype or on the value.
 * Undefined is not: JSON drops it from an object and writes null for it in an array. The walk calls no getter and no
 * `toJSON`, and goes into an object it met before no more: a shared value is checked once, and a cycle ends.
 */
function isJsonData(value: unknown): boolean {
	const objectsSerialize = hasToJSON(Object.prototype);
	const arraysSerialize = objectsSerialize || hasToJSON(Array.prototype);
	const met = new Set<object>();
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const item = pending.pop();
		switch (typeof item) {
			case "string":
			case "boolean":
				continue;
			case "number":
				if (Number.isFinite(item) && !Object.is(item, -0)) continue;
				return false;
			case "object":
				break;
			default:
				return false;
		}
		if (item === null || met.has(item)) continue;
		met.add(item);
		if (isProxy(item)) return false;
		if (Array.isArray(item)) {
			if (arraysSerialize || Object.getPrototypeOf(item) !== Array.prototype) return false;
			const length: number = item.length;
			if (Reflect.ownKeys(item).length !== length + 1) return false;
			for (let index = 0; index < length; index++) {
				const field = Reflect.getOwnPropertyDescriptor(item, String(index));
				if (!field?.enumerable || !("value" in field)) return false;
				pending.push(field.value);
			}
			continue;
		}
		if (objectsSerialize || Object.getPrototypeOf(item) !== Object.prototype) return false;
		for (const key of Reflect.ownKeys(item)) {
			if (typeof key !== "string" || key === "toJSON") return false;
			const field = Reflect.getOwnPropertyDescriptor(item, key);
			if (!field?.enumerable || !("value" in field)) return false;
			pending.push(field.value);
		}
	}
	return true;
}

/** Whether each of `keys` of `holder` is a data property holding {@link isJsonData}. */
function heldAsWritten(holder: object, keys: readonly string[]): boolean {
	for (const key of keys) {
		const field = Object.getOwnPropertyDescriptor(holder, key);
		if (!field || !("value" in field) || !isJsonData(field.value)) return false;
	}
	return true;
}

/**
 * Whether the cold accessors of `entry`, going cold, will read back the values it holds now, as far as any mark reads
 * them: neither the entry nor the message `shell` it keeps in memory has a `toJSON` (checked before any value they
 * hold is walked, as one can leave out a part JSON could not write), and each field the store takes (`entryKeys`, and
 * `messageKeys` of the message) holds data its JSON gives back unchanged ({@link isJsonData}).
 *
 * The accessors also resolve what the record holds (`resolveBlobRefsInEntriesSync` in `session-loader.ts`): image
 * payloads, provider `image_url`s and Cursor server records named by a blob reference become the blob's data, now or
 * once the store's tier restores it. Each of those is a string `isBlobRef` matches, the test the resolver's own site
 * collectors use. The marks that keep a value (a turn's call ids and names, a tool start) refuse a value holding any
 * such string ({@link jsonFits}); the stored-prompt summary and the journaled-prompt mark are projections of the
 * prompt's digest, request switches and `journalOnly`, fields the resolver never writes, recorded without that bound;
 * and the others answer from fields the resolver never writes either, so JSON identity is enough. The one transform
 * without a blob reference, the repair of legacy truncated snapcompact frames, changes compaction entries only, which
 * carry no mark.
 */
function recordHoldsAsWritten(
	entry: object,
	entryKeys: readonly string[],
	shell: object | undefined,
	messageKeys: readonly string[],
): boolean {
	if (hasToJSON(entry) || (shell !== undefined && hasToJSON(shell))) return false;
	return heldAsWritten(entry, entryKeys) && (shell === undefined || heldAsWritten(shell, messageKeys));
}

/** Record the marks of `entry` ({@link COLD_ENTRY_MARKS}) from what it holds or, cold, from what its accessors read. */
function recordColdMarks(entry: SessionEntry): void {
	const message: unknown = entry.type === "message" ? entry.message : undefined;
	if (entry.type === "custom_message") {
		setHiddenSlot(entry, COLD_ROLLOVER_REQUEST, isRolloverRequestEntry(entry));
		setHiddenSlot(entry, COLD_LIVE_VOICE_SCOPE, customMessageLiveVoiceScope(entry));
		setHiddenSlot(entry, COLD_OPENS_USER_TURN, customMessageOpensUserTurn(entry));
	} else if (entry.type === "mode_change") {
		setHiddenSlot(entry, COLD_APPROVED_PLAN_FILE, approvedPlanFileOf(entry));
	} else if (entry.type === "message" && isRecord(message) && message.role === "assistant") {
		setHiddenSlot(entry, COLD_EVAL_CALL, isEvalActivityEntry(entry));
		const calls = toolCallsMark(message.content);
		if (calls !== undefined) setHiddenSlot(entry, COLD_TOOL_CALLS, calls);
		const usage = message.usage;
		const cacheTokens = isRecord(usage) ? packColdCacheTokens(usage.cacheRead, usage.cacheWrite) : undefined;
		if (cacheTokens !== undefined) setHiddenSlot(entry, COLD_CACHE_TOKENS, cacheTokens);
	} else if (entry.type === "message" && isRecord(message) && entry.message.role === "toolResult") {
		const { toolName } = entry.message;
		if (toolName !== undefined && Object.hasOwn(TOOL_COMMAND_TRANSPORT_TOOLS, toolName)) {
			setHiddenSlot(entry, COLD_CHECKPOINT_TOOL, semanticToolResult(toolName, entry.message)?.toolName ?? null);
		}
	} else if (
		entry.type === "message" &&
		isRecord(message) &&
		(message.role === "custom" || message.role === "hookMessage")
	) {
		const opens = customMessageOpensUserTurn(entry);
		if (opens !== undefined) setHiddenSlot(entry, COLD_OPENS_USER_TURN, opens);
	} else if (entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE) {
		const start = readToolExecutionStart(entry);
		if (start === undefined) {
			setHiddenSlot(entry, COLD_TOOL_START, null);
		} else {
			const mark = toolStartMark(start, isRecord(entry.data) && typeof entry.data.startedAt === "string");
			if (jsonFits(mark, COLD_TOOL_START_MAX_BYTES)) {
				setHiddenSlot(entry, COLD_TOOL_START, mark.toolCallId);
				setHiddenSlot(entry, COLD_TOOL_START_NAME, mark.toolName);
				const detail = packColdToolStartDetail(mark);
				if (detail !== undefined) setHiddenSlot(entry, COLD_TOOL_START_DETAIL, detail);
			}
		}
	}
}

/** Copy the fields the entry index and cold policy read, leaving every historical body behind. */
export function policyShellOf(raw: FileEntry): SessionEntry {
	const shell: Record<string, unknown> = { type: raw.type, id: raw.id, timestamp: raw.timestamp };
	const message: unknown = raw.type === "message" ? raw.message : undefined;
	for (const key of ["parentId", "activeLeafId", "copyOf", "customType", "attribution"] as const) {
		if (!(key in raw)) continue;
		const value: unknown = (raw as unknown as Record<string, unknown>)[key];
		if (typeof value === "string" || value === null) shell[key] = value;
	}
	if (raw.type === "compaction") {
		shell.firstKeptEntryId = typeof raw.firstKeptEntryId === "string" ? raw.firstKeptEntryId : undefined;
		shell.providerReplayThroughEntryId =
			typeof raw.providerReplayThroughEntryId === "string" ? raw.providerReplayThroughEntryId : undefined;
		if ("firstKeptEntryIndex" in raw && typeof raw.firstKeptEntryIndex === "number") {
			shell.firstKeptEntryIndex = raw.firstKeptEntryIndex;
		}
		if (isRecord(raw.details) && typeof raw.details.kind === "string") shell.details = { kind: raw.details.kind };
	} else if (raw.type === "custom") {
		if (raw.customType === CONTEXT_NOTES_ENTRY_TYPE) {
			shell.data = contextNotesDataIsValid(raw.data) ? { version: 1, text: "" } : null;
		} else if (raw.customType === USER_TODO_EDIT_CUSTOM_TYPE && todoSnapshotPhases(raw)) {
			shell.data = { phases: [] };
		}
	} else if (raw.type === "message" && isRecord(message)) {
		if (message.role === "toolResult" && todoSnapshotPhases(raw)) {
			shell.message = { role: "toolResult", toolName: "todo", details: { phases: [] } };
		} else {
			shell.message = {
				role: typeof message.role === "string" ? message.role : undefined,
				attribution: typeof message.attribution === "string" ? message.attribution : undefined,
				steering: message.steering === true ? true : undefined,
				customType: typeof message.customType === "string" ? message.customType : undefined,
				details: isRecord(message.details) && message.details.steering === true ? { steering: true } : undefined,
			};
		}
	} else if (raw.type === "custom_message" && isRecord(raw.details)) {
		shell.details = { steering: raw.details.steering === true, fromParent: raw.details.fromParent === true };
	}
	if (
		raw.type === "custom_message" ||
		(raw.type === "message" && isRecord(message) && (message.role === "custom" || message.role === "hookMessage"))
	) {
		setHiddenSlot(shell, COLD_ROLLOVER_REQUEST, isRolloverRequestEntry(raw));
		setHiddenSlot(shell, COLD_OPENS_USER_TURN, customMessageOpensUserTurn(raw));
	}
	// Only policy and tree readers see the shell. The entry payload is read in the body pass.
	return shell as unknown as SessionEntry;
}

/** Advisory checksum of a raw entry's policy inputs. The final boundary decides which bodies stay whole. */
export function planKeyOf(shell: SessionEntry): number {
	const marks = shell as SessionEntry & ColdEntryMarkSlots;
	return Bun.hash.crc32(`${JSON.stringify(shell)}\0${marks[COLD_ROLLOVER_REQUEST]}\0${marks[COLD_OPENS_USER_TURN]}`);
}

/**
 * Record the marks of cold `entry` from the entry itself, each field the store holds read through its accessor, once
 * it is admitted ({@link marksMayBeRecordedAgain}), which reads no field: a refused entry keeps no mark.
 */
function recordMarksOfColdEntry(entry: object): void {
	if (isColdEntry(entry) && marksMayBeRecordedAgain(entry)) recordColdMarks(entry as SessionEntry);
}

/**
 * {@link COLD_MARKS_AGAIN}: the marks a change dropped from cold `entry`, recorded again from its fields
 * ({@link recordMarksOfColdEntry}). A refused entry leaves each reader called to compute its own answer from the
 * fields, so a getter one of them runs is a throw of that reader only.
 */
function recordColdMarksAgain(entry: object): void {
	const slots: ColdMarksAgainSlots = entry;
	delete slots[COLD_MARKS_AGAIN];
	recordMarksOfColdEntry(entry);
}

/**
 * Drop the marks of `entry` for a change the session announced (`cold-mark-changes.ts`). A cold entry that had marks
 * records them again at the first read of one ({@link COLD_MARKS_AGAIN}), so a change costs the readers one
 * computation of each such entry rather than one per read, as long as the entry is admitted then: one refused keeps no
 * mark, and every later read computes its answer from the fields.
 */
export function dropChangedColdMarks(entry: object): void {
	const slots: ColdEntryMarkSlots & ColdMarksAgainSlots = entry;
	let marked = slots[COLD_MARKS_AGAIN] !== undefined;
	for (const mark of COLD_ENTRY_MARKS) if (Object.hasOwn(entry, mark)) marked = true;
	dropColdMarks(entry);
	if (marked && isColdEntry(entry)) setHiddenSlot(entry, COLD_MARKS_AGAIN, recordColdMarksAgain);
}

/**
 * Make a cold `entry` whole again, in place: parse its record unfrozen and turn
 * every accessor back into a data property, `entry.message` staying the same
 * object. Without `resolveBlobs: false` image data are read back from the blob
 * store, but for snapcompact frames, which stay blob references that
 * `lazyImageDataSync` reads when a context build selects them. The entry
 * remembers its record, which it takes back when it goes cold again unchanged
 * ({@link convertToColdEntry}); a `message` entry whose field holds no cold
 * message of its own keeps it for the cold message a direct write took out
 * ({@link COLD_LEFT_RECORD}) until that message is made whole. A message the
 * entry went cold over before and a write put back in the field is made whole
 * from its own record. Returns false when `entry` is not cold.
 */
export function hydrateColdEntry(entry: object, options?: { resolveBlobs?: boolean }): boolean {
	const record = recordOf(entry);
	if (!record) return false;
	const resolveBlobs = options?.resolveBlobs !== false;
	const parsed = record.store.parse(record, resolveBlobs);
	const slots: ColdEntrySlots = entry;
	const shell = currentColdMessage(entry);
	if (shell) {
		const parsedMessage = parsed.message;
		if (typeof parsedMessage === "object" && parsedMessage !== null) {
			restoreFields(shell, parsedMessage as Record<string, unknown>, messageFieldAccessors);
		}
		const shellSlots: ColdMessageSlots & ColdMessageRecordSlots = shell;
		delete shellSlots[COLD_OWNER];
		delete shellSlots[COLD_OWN_RECORD];
		releaseColdMessageProxy(shell);
	} else {
		// A message the entry went cold over before and a write put back reads its own record: made whole from it, as a
		// write to it makes it. The message it displaced is one a write took out, below.
		const putBack = ownedColdMessage(entry);
		if (putBack) hydrateLeftMessage(putBack, resolveBlobs);
		if (parsed.type === "message" && isRecord(parsed.message) && !slots[COLD_LEFT_RECORD]) {
			// A direct write took the cold message out of the field, or the message went cold whole, which this cannot
			// tell apart: a message a write took out reads this record from now on. A record kept already is the one a
			// message an earlier write took out reads; the message taken out now keeps its own.
			const field = Object.getOwnPropertyDescriptor(entry, "message");
			if (field && "value" in field) setHiddenSlot(entry, COLD_LEFT_RECORD, record);
		}
	}
	restoreFields(entry, parsed, entryFieldAccessors);
	delete slots[COLD_STORE];
	delete slots[COLD_OFFSET];
	delete slots[COLD_LENGTH];
	delete slots[COLD_SHELL_RECORD];
	dropColdMarks(entry);
	setHiddenSlot(entry, COLD_FORMER, record);
	if (REFUSES_MARK_FIELD_WRITES) allowMarkFieldWrites(entry);
	record.store.noteHydration(entry);
	return true;
}

function restoreFields(
	target: object,
	source: Record<string, unknown>,
	accessors: ReadonlyMap<string, PropertyDescriptor>,
): void {
	for (const key of Object.keys(target)) {
		if (!isAccessorFrom(target, key, accessors)) continue;
		setOwnField(target, key, source[key]);
	}
}

/**
 * Cold `entry` as a plain object with the same fields in the same order, for
 * `prepareEntryForPersistence`: its record parsed with image data left as blob
 * references (a record holds an image inline only as a data URL, where the entry
 * was loaded so, or where the blob store could not take it) and with legacy truncated snapcompact
 * frames repaired, as resolving the record would, each value the entry keeps
 * in memory taken from the entry. The persisted line is the one the whole entry
 * gives, but a full write neither reads nor hashes nor stores again an image its
 * record holds as a reference.
 * `undefined` when `entry` is not cold.
 */
export function coldEntryForPersistence(entry: FileEntry): FileEntry | undefined {
	const record = recordOf(entry);
	if (!record) return undefined;
	const parsed = record.store.parse(record, false);
	repairTruncatedSnapcompactFrames(parsed as unknown as FileEntry);
	const view = fieldsOver(entry, parsed, entryFieldAccessors);
	const shell = currentColdMessage(entry);
	if (shell) view.message = fieldsOver(shell, isRecord(parsed.message) ? parsed.message : {}, messageFieldAccessors);
	return view as unknown as FileEntry;
}

/** Set `target[key]` as an own data property, even for a key such as `__proto__` that assignment treats apart. */
export function setOwnField(target: object, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** `holder`'s fields in key order: the value of each of its accessors from `record`, each data value its own. */
function fieldsOver(
	holder: object,
	record: Readonly<Record<string, unknown>>,
	accessors: ReadonlyMap<string, PropertyDescriptor>,
): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const key of Object.keys(holder)) {
		setOwnField(fields, key, isAccessorFrom(holder, key, accessors) ? record[key] : Reflect.get(holder, key));
	}
	return fields;
}

/**
 * Copy `source`'s fields onto `target` in key order: accessors shared, data
 * copied so the two share nothing mutable (data values are small), and
 * `define` given the first say over each key.
 */
function copyFields(
	source: object,
	target: Record<string, unknown>,
	accessors: ReadonlyMap<string, PropertyDescriptor>,
	define?: (key: string) => boolean,
): void {
	for (const key of Object.keys(source)) {
		if (define?.(key)) continue;
		if (isAccessorFrom(source, key, accessors)) {
			Object.defineProperty(target, key, accessors.get(key)!);
			continue;
		}
		const value: unknown = Reflect.get(source, key);
		setOwnField(target, key, typeof value === "object" && value !== null ? structuredClone(value) : value);
	}
}

/**
 * A new cold entry over the same record as cold `entry`: the same fields in
 * the same order, with its own message object, and `overrides` applied as
 * data. The copy shares no mutable value with `entry`. Its message is a cold
 * message over the record, but for a message the entry went cold over before
 * and a write put back, which the copy holds whole, read from its own record.
 */
export function copyColdEntry(entry: SessionEntry, overrides?: Readonly<Record<string, unknown>>): SessionEntry {
	const record = recordOf(entry);
	if (!record) throw new Error("Only a cold session entry can be copied over its record.");
	const copy: Record<string, unknown> = {};
	if (recordsHoldBlobs.has(entry)) recordsHoldBlobs.add(copy);
	const shell = currentColdMessage(entry);
	const putBack = shell ? undefined : ownedColdMessage(entry);
	copyFields(entry, copy, entryFieldAccessors, key => {
		if (overrides && Object.hasOwn(overrides, key)) {
			setOwnField(copy, key, overrides[key]);
			return true;
		}
		if (key !== "message" || (!shell && !putBack)) return false;
		const messageCopy: Record<string, unknown> = {};
		if (shell) {
			copyFields(shell, messageCopy, messageFieldAccessors);
			setHiddenSlot(messageCopy, COLD_OWNER, copy);
		} else if (putBack) {
			// Its accessors read another record than the copy's, and a proxy cannot be cloned: each field is read anew.
			const record = messageRecordOf(putBack);
			const parsed = record.store.parse(record, true).message;
			copyFields(putBack, messageCopy, messageFieldAccessors, field => {
				if (!isAccessorFrom(putBack, field, messageFieldAccessors)) return false;
				setOwnField(messageCopy, field, isRecord(parsed) ? parsed[field] : undefined);
				return true;
			});
		}
		setOwnField(copy, "message", messageCopy);
		return true;
	});
	for (const key of Object.keys(overrides ?? {})) {
		if (!Object.hasOwn(copy, key)) setOwnField(copy, key, overrides?.[key]);
	}
	setRecordSlots(copy, record);
	if (REFUSES_MARK_FIELD_WRITES) refuseMarkFieldWrites(copy);
	const marks: ColdEntryMarkSlots & ColdMarksAgainSlots = entry as object;
	for (const mark of COLD_ENTRY_MARKS) {
		const value = marks[mark];
		if (value !== undefined) setHiddenSlot(copy, mark, value);
	}
	if (marks[COLD_MARKS_AGAIN]) setHiddenSlot(copy, COLD_MARKS_AGAIN, marks[COLD_MARKS_AGAIN]);
	return copy as unknown as SessionEntry;
}

/**
 * A store is rewritten without the records that no entry names
 * ({@link compactColdStore}) only from this size on: below it, the space such
 * records take does not matter.
 */
const COMPACT_MIN_BYTES = 4 * 1024 * 1024;
/**
 * The share of a store's bytes in records that no entry names, from which the
 * store is rewritten ({@link compactColdStore}). After a rewrite the store holds
 * only named records, so it stays below 1.5 times the bytes the entries name,
 * and the bytes a rewrite copies are at most twice the bytes it drops.
 */
const COMPACT_DEAD_SHARE = 1 / 3;

/** Set a hidden slot as {@link setHiddenSlot} does; false, with nothing changed, where the slot cannot be set (a frozen entry). */
function moveHiddenSlot(target: object, key: symbol, value: unknown): boolean {
	return Reflect.defineProperty(target, key, { value, writable: true, enumerable: false, configurable: true });
}

/**
 * Rewrite `store` without the records that none of `entries` names. A cold
 * entry names its record, and an entry made whole names the former record
 * that it takes back when it goes cold unchanged. The store only appends:
 * an entry that a write changed (a prune pass that blanks a tool result) goes
 * back to the store as a new record and leaves its old record behind. So the
 * rewrite runs when the store holds {@link COMPACT_MIN_BYTES} or more and at
 * least {@link COMPACT_DEAD_SHARE} of its bytes are in records no entry names.
 * Each of `entries` that names a record of `store` then names its copy in the
 * new store, which is returned. The result is undefined when nothing is to be
 * dropped or the rewrite failed; `store` then stays in use. A copy of an entry
 * that is not in `entries` (in a snapshot taken to roll a switch back, in a
 * deferred reader's branch, in a persistent copy of the session) still names
 * `store`: `store` stays open while such a copy refers to it, and closes when
 * it is collected.
 */
export function compactColdStore(entries: readonly SessionEntry[], store: ColdEntryStore): ColdEntryStore | undefined {
	if (store.bytes < COMPACT_MIN_BYTES) return undefined;
	const named = new Map<number, ColdRecord>();
	let namedBytes = 0;
	const name = (record: ColdRecord | undefined): void => {
		if (record?.store !== store || named.has(record.offset)) return;
		named.set(record.offset, record);
		namedBytes += record.length;
	};
	for (const entry of entries) {
		const slots: ColdEntrySlots = entry as object;
		name(recordOf(entry));
		name(slots[COLD_FORMER]);
	}
	if (store.bytes - namedBytes < store.bytes * COMPACT_DEAD_SHARE) return undefined;
	const rewritten = store.rewrite([...named.values()].sort((a, b) => a.offset - b.offset));
	if (!rewritten) return undefined;
	for (const entry of entries) {
		const slots: ColdEntrySlots = entry as object;
		const copy = slots[COLD_STORE] === store ? rewritten.moved.get(slots[COLD_OFFSET] ?? 0) : undefined;
		// The store first: an entry whose slots cannot be set keeps naming its old record, which stays readable.
		if (copy && moveHiddenSlot(entry, COLD_STORE, copy.store)) {
			moveHiddenSlot(entry, COLD_OFFSET, copy.offset);
			moveHiddenSlot(entry, COLD_LENGTH, copy.length);
		}
		const former = slots[COLD_FORMER];
		const formerCopy = former?.store === store ? rewritten.moved.get(former.offset) : undefined;
		if (formerCopy) moveHiddenSlot(entry, COLD_FORMER, formerCopy);
	}
	return rewritten.store;
}

/**
 * Make `entry` cold, in place: write its record to the store `openStore`
 * returns (called only when a record is written) and turn into an accessor
 * each value of the entry too large to keep ({@link COLD_STRING_MAX_UNITS},
 * {@link COLD_JSON_MAX_BYTES}), each value of its `message` but the small ones
 * of {@link MESSAGE_FIELDS_KEPT_WHILE_SMALL}, and for a type of
 * `ColdKind.coreCustom` (cold-entry-policy.ts) every value but the tree fields, `customType`
 * and a small `runtime`. An entry made whole from this
 * store whose values are unchanged takes its former record back instead of
 * writing a new one. Pass `imagesExternalized` for an entry parsed from a
 * session file, whose image data are blob references already, and `paced`
 * from a load, which converts a whole transcript in one burst: the record's
 * bytes count toward the next paced collection
 * (`COLLECT_AFTER_RECORD_BYTES` in cold-entry-store.ts), as a read's do. Returns false,
 * changing nothing, when every value stays, `entry` is cold already, the
 * store is closed, also when it closes while it takes the record or while
 * the marks read it back (a sink of a failed write's warning that ends the
 * session), or the record cannot be made, which only a value JSON cannot
 * write causes ({@link entryRecordText}; reported once per store): the entry
 * then stays whole.
 */
export function convertToColdEntry(
	entry: SessionEntry,
	openStore: () => ColdEntryStore,
	options?: { imagesExternalized?: boolean; paced?: boolean },
): boolean {
	const slots: ColdEntrySlots = entry as object;
	if (isColdEntry(entry) || !Object.isExtensible(entry)) return false;
	const holder = entry as unknown as Record<string, unknown>;
	// Only a data field holds a cold message (currentColdMessage): a message a getter gives is no shell, but an
	// entry field.
	const messageField = entry.type === "message" ? Object.getOwnPropertyDescriptor(holder, "message") : undefined;
	const message: unknown = messageField && "value" in messageField ? messageField.value : undefined;
	const shell =
		typeof message === "object" && message !== null && !Array.isArray(message) && Object.isExtensible(message)
			? (message as Record<string, unknown>)
			: undefined;
	const messageKeys = shell
		? coldFields(shell, MESSAGE_FIELDS_IN_MEMORY, MESSAGE_FIELDS_KEPT_WHILE_SMALL, MESSAGE_IDENTITY_FIELDS)
		: [];
	const entryKeys = (
		coldKindOf(entry).coreCustom
			? coldFields(holder, CORE_CUSTOM_FIELDS_IN_MEMORY, CORE_CUSTOM_FIELDS_KEPT_WHILE_SMALL)
			: coldFields(holder, ENTRY_FIELDS_IN_MEMORY, undefined)
	).filter(key => key !== "message" || !shell);
	if (entryKeys.length === 0 && messageKeys.length === 0) return false;

	const store = openStore();
	if (!store.writable) return false;
	let text: string;
	try {
		text = options?.imagesExternalized ? loadedEntryRecordText(entry) : entryRecordText(entry, store.blobs);
	} catch (error) {
		// Only a value JSON cannot write gets here (a cycle, a getter or `toJSON`
		// that throws, a text past the engine's longest string): never an entry
		// parsed from a transcript line shorter than that, and its transcript
		// write fails too.
		store.noteRecordFailure(error);
		return false;
	}
	const data = Buffer.from(text, "utf8");
	if (text.includes(BLOB_PREFIX)) recordsHoldBlobs.add(entry);
	else recordsHoldBlobs.delete(entry);
	// A size measured before an unnamed change is stale, and a cold entry is not measured again.
	if (measuredUnits.get(entry)?.generation !== measuredGeneration) measuredUnits.delete(entry);
	const former = slots[COLD_FORMER];
	let record: ColdRecord;
	try {
		record = former && store.holds(former, data) ? former : store.append(data);
	} catch (error) {
		// The store closed while it wrote a batch (cold-entry-store.ts `append`): it can read no record back.
		if (!store.writable) return false;
		throw error;
	}
	delete slots[COLD_FORMER];
	// Decided from what the cold entry's accessors read back, and only from plain data in memory (marksMayBeRecorded):
	// from the values held now while the record gives back each the store takes unchanged, else from the cold entry once
	// every accessor is in place. See COLD_ENTRY_MARKS for how long each answers.
	const heldMessage = shell && messageKeys.length > 0 ? { message: shell, storeBacked: messageKeys } : undefined;
	const admitted = marksMayBeRecorded(entry, entryKeys, heldMessage);
	const asWritten = admitted && recordHoldsAsWritten(entry, entryKeys, shell, messageKeys);
	if (asWritten) recordColdMarks(entry);
	// The marks below read the record back through the accessors; the fields those replace are kept to undo the
	// conversion when that read lets the store close.
	const marksReadRecord = admitted && !asWritten;
	const movesMessage = shell !== undefined && messageKeys.length > 0;
	const entryBefore = marksReadRecord ? fieldsHeld(entry, movesMessage ? [...entryKeys, "message"] : entryKeys) : [];
	const messageBefore = marksReadRecord && shell && movesMessage ? fieldsHeld(shell, messageKeys) : [];
	setRecordSlots(entry, record);
	for (const key of entryKeys) Object.defineProperty(entry, key, entryFieldAccessor(key));
	if (shell && movesMessage) {
		setHiddenSlot(shell, COLD_OWNER, entry);
		admitColdMessageProxy(shell);
		// The record the entry keeps for a message a direct write took out is that message's (messageRecordOf). This
		// message and the entry name the record it goes cold over, so that message put back is not taken for this one.
		if (slots[COLD_LEFT_RECORD]) {
			setHiddenSlot(shell, COLD_OWN_RECORD, record);
			setHiddenSlot(entry, COLD_SHELL_RECORD, record);
		}
		for (const key of messageKeys) Object.defineProperty(shell, key, messageFieldAccessor(key));
		// The message keeps its identity, so its conversion for the model would
		// keep the bodies it held in memory; none is kept while it is cold.
		forgetConvertMemo(shell);
	}
	if (marksReadRecord) {
		// The marks read the record back through the accessors, and no field read follows: kept for one, the record
		// would hold the entry's bodies in memory until other reads push it out.
		const kept = store.keepsMaterialized(record);
		try {
			recordMarksOfColdEntry(entry);
		} catch (error) {
			if (store.writable) throw error;
		}
		// A record still gathered is written by that read, and a sink of a failed write's warning can close the store
		// there (cold-entry-store.ts `#flushOrFail`): a closed store reads no record back, so the entry takes back
		// what it held, as if it had never gone cold.
		if (!store.writable) {
			dropColdMarks(entry);
			delete slots[COLD_STORE];
			delete slots[COLD_OFFSET];
			delete slots[COLD_LENGTH];
			restoreFieldsHeld(entry, entryBefore);
			if (shell && movesMessage) {
				restoreFieldsHeld(shell, messageBefore);
				const shellSlots: ColdMessageSlots & ColdMessageRecordSlots = shell;
				delete shellSlots[COLD_OWNER];
				delete shellSlots[COLD_OWN_RECORD];
				delete slots[COLD_SHELL_RECORD];
				releaseColdMessageProxy(shell);
			}
			if (former) setHiddenSlot(entry, COLD_FORMER, former);
			return false;
		}
		if (!kept) store.forgetMaterialized(record);
	}
	if (REFUSES_MARK_FIELD_WRITES) refuseMarkFieldWrites(entry);
	if (options?.paced) store.paceRecord(data.length);
	return true;
}

/** The own property descriptors of `holder` named `keys`, in that order, for {@link restoreFieldsHeld}. */
function fieldsHeld(holder: object, keys: readonly string[]): (readonly [string, PropertyDescriptor])[] {
	const held: (readonly [string, PropertyDescriptor])[] = [];
	for (const key of keys) {
		const field = Object.getOwnPropertyDescriptor(holder, key);
		if (field) held.push([key, field]);
	}
	return held;
}

/** Put back the properties {@link fieldsHeld} took of `holder`; each keeps its place in the key order. */
function restoreFieldsHeld(holder: object, held: readonly (readonly [string, PropertyDescriptor])[]): void {
	for (const [key, field] of held) Object.defineProperty(holder, key, field);
}

/**
 * {@link COLD_TOOL_CALLS} of an assistant turn's `content`, packed ({@link packColdToolCalls}): at each call's content
 * index its `type`, `id` and `name`, every other block null; undefined when the content is no array, a call has no
 * `arguments` or null ones (which a reader of the turn tells apart only by its record), an `id` or a `name` that is
 * present and no string (which the packed text cannot hold), or the mark passes {@link COLD_TOOL_CALLS_MAX_BYTES}.
 */
function toolCallsMark(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const calls: (ColdToolCall | null)[] = [];
	for (const block of content) {
		if (!isRecord(block) || block.type !== "toolCall") calls.push(null);
		else if (block.arguments === undefined || block.arguments === null) return undefined;
		else if (
			(block.id !== undefined && typeof block.id !== "string") ||
			(block.name !== undefined && typeof block.name !== "string")
		) {
			return undefined;
		} else calls.push({ type: "toolCall", id: block.id, name: block.name } as ColdToolCall);
	}
	return jsonFits(calls, COLD_TOOL_CALLS_MAX_BYTES) ? packColdToolCalls(calls) : undefined;
}

/** What the mark of a start ({@link COLD_TOOL_START}) keeps of `start`; `ownTime` when its data names its start time. */
function toolStartMark(start: ToolExecutionStartData, ownTime: boolean): ColdToolStart {
	const mark: { -readonly [Key in keyof ColdToolStart]: ColdToolStart[Key] } = {
		toolCallId: start.toolCallId,
		toolName: start.toolName,
	};
	if (ownTime) mark.startedAt = start.startedAt;
	if (start.intent !== undefined) mark.intent = start.intent;
	if (start.args !== undefined) mark.argsStored = true;
	return mark;
}

/** {@link hydrateColdEntry} with `options` for each of `entries` that `boundary` keeps whole ({@link belongsCold}). */
export function hydrateKeptEntries(
	entries: readonly SessionEntry[],
	boundary: ColdBoundary,
	options?: { resolveBlobs?: boolean },
): void {
	for (let index = 0; index < entries.length; index++) {
		if (!belongsCold(boundary, index)) hydrateColdEntry(entries[index]!, options);
	}
}

/** {@link convertToColdEntry} for each of `entries` that `boundary` leaves cold ({@link belongsCold}). */
export function convertColdEntries(
	entries: readonly SessionEntry[],
	boundary: ColdBoundary,
	openStore: () => ColdEntryStore,
	options?: { paced?: boolean },
): void {
	for (let index = 0; index < entries.length; index++) {
		if (belongsCold(boundary, index)) convertToColdEntry(entries[index]!, openStore, options);
	}
}

/**
 * `byId` as the targets of a live patch or of prune and patch records from another writer. Make each cold target
 * whole with its images still named by blob references ({@link hydrateColdEntry}), since writing through an
 * accessor would read back the images the record is about to replace. Each hydrated target is pushed to `hydrated`.
 */
export function wholeTargetsOf(byId: EntryPatchTargets, hydrated?: SessionEntry[]): EntryPatchTargets {
	return {
		get(id) {
			const target = byId.get(id);
			if (target && hydrateColdEntry(target, { resolveBlobs: false })) hydrated?.push(target);
			return target;
		},
	};
}

endLoopDelegate(loopDelegate);
