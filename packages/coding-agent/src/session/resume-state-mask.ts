import { isRecord } from "@oh-my-pi/pi-utils";
import { HINDSIGHT_APPEND_ENTRY_TYPE, HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "../hindsight/append-entry";
import {
	maskMemoryTranscriptScopes,
	type MemoryTranscriptState,
	memoryTranscriptReducer,
	refusedRecordsMaskedScopes,
} from "../hindsight/memory-transcript";
import {
	fromCodes,
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	isCodes,
} from "../hindsight/retain-entry";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import type { RefusedMasking } from "./resume-record";

export type ResumeStateMaskChange = "base-state-literal" | "encoded-state-literal" | "state-decode-failed";
/** A state a build made holds what the base check calls a base-state literal under a name of its own. */
export type ResumeBuiltStateMaskChange = Exclude<ResumeStateMaskChange, "base-state-literal"> | "built-state-literal";

const HINDSIGHT_UTF16_FIELDS = [
	"scopeCodes",
	"firstEntryCodes",
	"lastEntryCodes",
	"documentCodes",
	"operationCodes",
	"lastOperationCodes",
	"sessionIdCodes",
] as const;

const JSON_ESCAPES: Readonly<Record<string, string>> = {
	'"': '"',
	"\\": "\\",
	"/": "/",
	b: "\b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
};
const JSON_ESCAPE = /\\(u[0-9a-fA-F]{4}|["\\/bfnrt])/g;
/**
 * Decode passes: a state string can hold JSON text (an Envoy word) whose strings hold JSON text again, two levels;
 * two more leave a margin. A bound keeps the search linear in the text, which a decode to a fixed point is not.
 */
const JSON_ESCAPE_PASSES = 4;

/**
 * Whether `text` spells a held literal at any level of its JSON string escapes, such as `\u0073` for an `s`: each pass
 * decodes one level, up to {@link JSON_ESCAPE_PASSES}, and every stage is searched. A later pass can decode a literal's
 * own characters away (`\\n` first spells a backslash and an n, then a newline), so a search of the last stage alone
 * misses a literal an earlier one spells. Each `\uXXXX` is one UTF-16 code unit, so an escaped surrogate pair decodes
 * to its character; an escape JSON does not define stays as it is. A decode past what the text meant can cost a
 * record, never store a literal.
 */
function escapedLiteral(text: string, mask: SessionStoreMask): boolean {
	if (!text.includes("\\")) return false;
	let decoded = text;
	for (let pass = 0; pass < JSON_ESCAPE_PASSES; pass++) {
		const next = decoded.replace(JSON_ESCAPE, (_match, escape: string) =>
			escape[0] === "u" ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : JSON_ESCAPES[escape]!,
		);
		if (next === decoded) return false;
		decoded = next;
		if (mask.hasLiteral(decoded)) return true;
	}
	return false;
}

/** Decoded JSON can be as deep as an entry. Search keys and values without recursion or changing either. */
function hasLiteral(state: unknown, held: (text: string) => boolean): boolean {
	const pending: unknown[] = [state];
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === "string") {
			if (held(value)) return true;
		} else if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item === "string" || (typeof item === "object" && item !== null)) pending.push(item);
			}
		} else if (isRecord(value)) {
			for (const key in value) {
				if (!Object.hasOwn(value, key)) continue;
				if (held(key)) return true;
				const item = value[key];
				if (typeof item === "string" || (typeof item === "object" && item !== null)) pending.push(item);
			}
		}
	}
	return false;
}

/**
 * Check a decode of a base state, before its reducer steps mutate it, or of a state a build made, before its record is
 * stored. Regexes are deliberately absent: only their rule identities are compared. Encoded copied text, and text
 * whose JSON escapes spell a literal, is decoded operation-locally and never stored.
 */
export function resumeStateMaskChange(
	id: string,
	state: unknown,
	mask: SessionStoreMask,
): ResumeStateMaskChange | undefined {
	const literal = (text: string) => mask.hasLiteral(text);
	if (hasLiteral(state, literal)) return "base-state-literal";
	try {
		if (isRecord(state) && id === "pi-envoy.answers" && Array.isArray(state.records)) {
			for (const item of state.records) {
				if (!isRecord(item) || !Array.isArray(item.words)) continue;
				for (const word of item.words) {
					if (typeof word !== "string") continue;
					// Words are JSON tuples. The raw search covers once-escaped literals; this parse also covers JSON
					// text inside the tuple. decodeSessionAnswerWord would drop that text and cannot serve this check.
					if (hasLiteral(JSON.parse(word), literal)) return "encoded-state-literal";
				}
			}
		}
		if (isRecord(state) && id === memoryTranscriptReducer.id && Array.isArray(state.journal)) {
			for (const entry of state.journal) {
				if (!isRecord(entry) || entry.type !== "custom" || !isRecord(entry.data)) continue;
				if (
					entry.customType !== HINDSIGHT_RETAIN_ENTRY_TYPE &&
					entry.customType !== HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE &&
					entry.customType !== HINDSIGHT_APPEND_ENTRY_TYPE &&
					entry.customType !== HINDSIGHT_APPEND_PENDING_ENTRY_TYPE
				)
					continue;
				// These are the existing retain/append formats' UTF-16 fields, not arbitrary numeric entry data.
				for (const field of HINDSIGHT_UTF16_FIELDS) {
					const codes = entry.data[field];
					if (isCodes(codes) && hasLiteral(fromCodes(codes), literal)) return "encoded-state-literal";
				}
				if (Array.isArray(entry.data.openOperationCodes)) {
					for (const codes of entry.data.openOperationCodes) {
						if (isCodes(codes) && hasLiteral(fromCodes(codes), literal)) return "encoded-state-literal";
					}
				}
			}
		}
		// Any valid JSON spelling of a literal, in any string or key: the raw search sees the spelling JSON.stringify
		// writes, and a `\uXXXX` escape of any of its characters is the same value.
		if (hasLiteral(state, text => escapedLiteral(text, mask))) return "encoded-state-literal";
	} catch {
		// The caller reports only this fixed reason, never decoder errors or encoded content.
		return "state-decode-failed";
	}
	return undefined;
}

/** {@link resumeStateMaskChange} of a state a build made: its raw literal is not a base's. */
export function resumeBuiltStateMaskChange(
	id: string,
	state: unknown,
	mask: SessionStoreMask,
): ResumeBuiltStateMaskChange | undefined {
	const reason = resumeStateMaskChange(id, state, mask);
	return reason === "base-state-literal" ? "built-state-literal" : reason;
}

/**
 * The state a record stores for a state a build made: the memory transcript with each Hindsight scope that holds a
 * held literal, and each scope a record of the session stored masked before, in its masked form, which holds no part of
 * the scope and still names the scope's state to a read with this user's key; undefined where the record stores the
 * state as the build made it. Only literals, as {@link resumeStateMaskChange}. With no mask, or an empty one, only the
 * scopes stored masked before are masked: such a scope stays masked whatever the mask now holds. `refused` holds what
 * the compactions the build did not compose on stored masked, as stored (their records, and the policies kept where
 * records were left out): the forms they store stay masked, and where one cannot be read for them (another key's, a
 * later version's), every scope is stored masked ({@link refusedRecordsMaskedScopes}).
 */
export function maskResumeState(
	id: string,
	decoded: () => unknown,
	mask: SessionStoreMask | null,
	refused?: RefusedMasking,
): unknown | undefined {
	if (id !== memoryTranscriptReducer.id) return undefined;
	// The build's own fold made this state, so its shape is the reducer's; no stored text is admitted here.
	const state = decoded();
	if (!isRecord(state) || !Array.isArray(state.journal)) return undefined;
	const held = mask === null || mask.empty ? undefined : mask;
	return maskMemoryTranscriptScopes(
		state as unknown as MemoryTranscriptState,
		scope => held !== undefined && (held.hasLiteral(scope) || escapedLiteral(scope, held)),
		refused === undefined || (refused.records.length === 0 && refused.policies.length === 0)
			? undefined
			: refusedRecordsMaskedScopes(refused.records, refused.policies),
	);
}
