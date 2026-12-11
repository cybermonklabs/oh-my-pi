import { isRecord } from "@oh-my-pi/pi-utils";
import { HINDSIGHT_APPEND_ENTRY_TYPE, HINDSIGHT_APPEND_PENDING_ENTRY_TYPE } from "../hindsight/append-entry";
import { memoryTranscriptReducer } from "../hindsight/memory-transcript";
import {
	fromCodes,
	HINDSIGHT_RETAIN_ENTRY_TYPE,
	HINDSIGHT_RETAIN_PENDING_ENTRY_TYPE,
	isCodes,
} from "../hindsight/retain-entry";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import { decodeEncodedJson } from "./session-reducers";
import { promptRecordsReducer } from "./session-tools";

export type ResumeStateMaskChange = "base-state-literal" | "encoded-state-literal" | "state-decode-failed";

const HINDSIGHT_UTF16_FIELDS = [
	"scopeCodes",
	"firstEntryCodes",
	"lastEntryCodes",
	"documentCodes",
	"operationCodes",
	"lastOperationCodes",
	"sessionIdCodes",
] as const;

/** Decoded JSON can be as deep as an entry. Search keys and values without recursion or changing either. */
function hasLiteral(state: unknown, mask: SessionStoreMask): boolean {
	const pending: unknown[] = [state];
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value === "string") {
			if (mask.hasLiteral(value)) return true;
		} else if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item === "string" || (typeof item === "object" && item !== null)) pending.push(item);
			}
		} else if (isRecord(value)) {
			for (const key in value) {
				if (!Object.hasOwn(value, key)) continue;
				if (mask.hasLiteral(key)) return true;
				const item = value[key];
				if (typeof item === "string" || (typeof item === "object" && item !== null)) pending.push(item);
			}
		}
	}
	return false;
}

/**
 * Check a decode of the base, before its reducer steps mutate it. Regexes are deliberately absent: only their rule
 * identities are compared. Encoded copied text is decoded operation-locally; neither it nor a masked state is stored.
 */
export function resumeStateMaskChange(
	id: string,
	state: unknown,
	mask: SessionStoreMask,
): ResumeStateMaskChange | undefined {
	if (hasLiteral(state, mask)) return "base-state-literal";
	if (!isRecord(state)) return undefined;
	try {
		if (id === promptRecordsReducer.id && Array.isArray(state.stored)) {
			for (const item of state.stored) {
				if (isRecord(item) && typeof item.prompt === "string") {
					// Search the raw parse, including unknown fields that prompt normalization would discard.
					if (hasLiteral(decodeEncodedJson(item.prompt), mask)) return "encoded-state-literal";
				}
			}
		}
		if (id === "pi-envoy.answers" && Array.isArray(state.records)) {
			for (const item of state.records) {
				if (!isRecord(item) || !Array.isArray(item.words)) continue;
				for (const word of item.words) {
					if (typeof word !== "string") continue;
					// Words are JSON tuples. The raw search covers once-escaped literals; this parse also covers JSON
					// text inside the tuple. decodeSessionAnswerWord would drop that text and cannot serve this check.
					if (hasLiteral(JSON.parse(word), mask)) return "encoded-state-literal";
				}
			}
		}
		if (id === memoryTranscriptReducer.id && Array.isArray(state.journal)) {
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
					if (isCodes(codes) && hasLiteral(fromCodes(codes), mask)) return "encoded-state-literal";
				}
				if (Array.isArray(entry.data.openOperationCodes)) {
					for (const codes of entry.data.openOperationCodes) {
						if (isCodes(codes) && hasLiteral(fromCodes(codes), mask)) return "encoded-state-literal";
					}
				}
			}
		}
	} catch {
		// The caller reports only this fixed reason, never decoder errors or encoded content.
		return "state-decode-failed";
	}
	return undefined;
}
