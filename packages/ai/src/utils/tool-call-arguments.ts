import { nestsDeeperThan, parseJsonWithRepair } from "@oh-my-pi/pi-utils";
import type { ToolCall } from "../types";

/**
 * Most levels of arrays and objects a call's arguments may nest. Between 10,000 and 20,000 levels the
 * token count, the session writer and the request builders overflow the stack, so one such call in the
 * history would fail every later request of its session, after a restart too.
 */
export const MAX_ARGUMENT_LEVELS = 1_000;

/** Final arguments must not reuse the streaming parser's auto-closed preview. */
export function parseToolCallArguments(json: string | undefined): ToolCall["arguments"] {
	// Some providers omit arguments entirely for zero-argument tools.
	if (!json?.trim()) return {};
	try {
		const args = parseJsonWithRepair<ToolCall["arguments"]>(json);
		// Each level is at least one character of the text, so a short text needs no walk.
		if (json.length > MAX_ARGUMENT_LEVELS && nestsDeeperThan(args, MAX_ARGUMENT_LEVELS)) {
			throw new Error(`the arguments nest more than ${MAX_ARGUMENT_LEVELS} arrays and objects inside each other`);
		}
		return args;
	} catch (error) {
		return invalidToolCallArguments(json, error);
	}
}

/**
 * Max `function_call.arguments` length OpenAI accepts on replay; larger valid JSON is compacted on replay, and
 * the request builders shorten what is still over it (`fitOpenAIRequestStrings`).
 */
export const REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH = 1_048_576;

/** Code points in `text` from `start` to `end`; a surrogate pair cut by `end` counts its high half. */
export function codePointCount(text: string, start = 0, end = text.length): number {
	let count = 0;
	for (let position = start; position < end; position++) {
		const code = text.charCodeAt(position);
		if (code >= 0xd800 && code <= 0xdbff && position + 1 < end) {
			const next = text.charCodeAt(position + 1);
			if (next >= 0xdc00 && next <= 0xdfff) position++;
		}
		count++;
	}
	return count;
}

/**
 * Whether `text` is longer than the replay cap. The provider counts code points, so text of exactly the cap in code
 * points is at the cap even when astral characters make it longer in UTF-16 units.
 */
export function isOverReplayCap(text: string): boolean {
	// A string has at most as many code points as UTF-16 units.
	return (
		text.length > REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH &&
		codePointCount(text) > REPLAYABLE_TOOL_CALL_ARGUMENTS_MAX_LENGTH
	);
}

/**
 * Drop JSON whitespace outside string literals, preserving every other byte verbatim.
 *
 * Re-serializing (parse + `JSON.stringify`) would rewrite number literals (`1.50`, `1e400` ->
 * `Infinity` -> `null`), key order, and duplicate keys; a lexical scan keeps the exact text the
 * model emitted minus insignificant whitespace, which is all that trips the replay cap.
 */
export function compactJsonWhitespaceOutsideStrings(json: string): string {
	let result = "";
	let segmentStart = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < json.length; i++) {
		const ch = json.charAt(i);
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			result += json.slice(segmentStart, i);
			let next = i + 1;
			while (next < json.length) {
				const ws = json.charAt(next);
				if (ws !== " " && ws !== "\t" && ws !== "\n" && ws !== "\r") break;
				next++;
			}
			segmentStart = next;
			i = next - 1;
		}
	}
	return result + json.slice(segmentStart);
}

/**
 * Native Responses `function_call.arguments` to persist for replay.
 *
 * {@link parseToolCallArguments} repairs some invalid JSON (e.g. `"name": ,`) and the tool runs with the
 * repaired value; replay must carry what was executed (#14155), not the {@link invalidToolCallArguments}
 * diagnostic it substitutes for stored arguments that do not parse (#15568).
 * Returns `raw` when it already parses within the replay cap or the arguments were unrepairable, the
 * lexically compacted `raw` when valid `raw` exceeds the cap, else the executed arguments. Stored text is
 * never truncated; a request shortens its own copy of text still over the cap.
 */
export function replayableToolCallArguments(raw: string, executed: ToolCall["arguments"]): string {
	try {
		JSON.parse(raw);
		// Replaying >1MiB of insignificant whitespace trips `string_above_max_length` (#22900).
		// Compact lexically, never by re-serializing `executed`: re-serialization rewrites number
		// literals, key order, and duplicate keys. Content still over the cap after compaction is
		// stored as-is; the request builders shorten the copy they send.
		return isOverReplayCap(raw) ? compactJsonWhitespaceOutsideStrings(raw) : raw;
	} catch {
		return executed && typeof executed === "object" && "__parseError" in executed ? raw : JSON.stringify(executed);
	}
}

/** Longest raw argument text kept in the parse-error diagnostic. */
export const INVALID_ARGUMENTS_RAW_LIMIT = 512;
const TRUNCATED_SUFFIX = /… \[truncated \d+ chars\]$/;

/** Bound raw argument text for a diagnostic. Text this function already bounded is returned unchanged. */
export function boundRawToolArguments(raw: string): string {
	if (raw.length <= INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	if (TRUNCATED_SUFFIX.exec(raw)?.index === INVALID_ARGUMENTS_RAW_LIMIT) return raw;
	return `${raw.slice(0, INVALID_ARGUMENTS_RAW_LIMIT)}… [truncated ${raw.length - INVALID_ARGUMENTS_RAW_LIMIT} chars]`;
}

/** Preserve a bounded diagnostic, never any partially recovered executable keys. */
export function invalidToolCallArguments(raw: string, error: unknown): ToolCall["arguments"] {
	return {
		__parseError: error instanceof Error ? error.message : String(error),
		__rawJson: boundRawToolArguments(raw),
	};
}
