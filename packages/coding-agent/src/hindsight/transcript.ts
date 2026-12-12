/**
 * Pull plain-text user/assistant messages out of a session manager.
 *
 * These `{role, content, timestamp}` records are our internal conversation
 * shape. The Hindsight retain API ultimately receives a serialized transcript
 * string, so we drop tool calls, tool results, bash execution wrappers, custom
 * messages, and anything else that isn't a primary conversation turn. Each
 * surviving message's `TextContent` parts are joined with newlines. The
 * SessionEntry timestamp is preserved on the internal record as the source
 * event time.
 *
 * The append mode reads entries with {@link extractAppendRecords} instead: it also turns each
 * tool call into an `action` turn that names the call's targets, and cuts the texts that
 * `hindsight.retainExcludePatterns` matches ({@link cutExcludedText}).
 */

import * as path from "node:path";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { editInspect } from "@oh-my-pi/pi-natives";
import { splitPathAndSel } from "@oh-my-pi/pi-tui/tools/read";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { EditModeSetting } from "../edit/settings";
import type { SessionEntry } from "../session/session-entries";
import { type HindsightMessage, hasSubstantiveContent } from "./content";

export interface ReadonlySessionManagerLike {
	getEntries(): SessionEntry[];
}

/**
 * Walk session entries top-to-bottom, returning a flat user/assistant list.
 *
 * Implementation choices:
 * - Skip entries whose type isn't `"message"` (compaction, branch_summary,
 *   custom_message, tool exec records, ...). Those don't represent a
 *   conversational turn, only the LLM's plain-text utterances do.
 * - Skip messages whose role isn't `"user"` or `"assistant"`. We deliberately
 *   ignore `toolResult`, `bashExecution`, `hookMessage`, etc. — they're noise
 *   for memory purposes.
 * - For assistant messages, only `text` blocks contribute. Thinking and
 *   toolCall blocks are intentionally dropped: the user never saw them, so
 *   retaining them would prime recall on internal monologue.
 */
export function extractMessages(sessionManager: ReadonlySessionManagerLike): HindsightMessage[] {
	const messages: HindsightMessage[] = [];
	for (const entry of sessionManager.getEntries()) {
		const message = toHindsightMessage(entry);
		if (message) messages.push(message);
	}
	return messages;
}

/** A message {@link extractMessages} keeps, with the id of the session entry it came from. */
export interface HindsightMessageEntry {
	entryId: string;
	/** Position of the entry in `entries`, the session file's order. */
	index: number;
	message: HindsightMessage;
}

/** {@link extractMessages} over `entries`, keeping each message's entry id and position. */
export function extractMessageEntries(entries: readonly SessionEntry[]): HindsightMessageEntry[] {
	const records: HindsightMessageEntry[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index];
		const message = toHindsightMessage(entry);
		if (message) records.push({ entryId: entry.id, index, message });
	}
	return records;
}

function toHindsightMessage(entry: SessionEntry): HindsightMessage | undefined {
	if (entry.type !== "message") return undefined;
	const msg = entry.message;
	const role = msg.role;
	if (role !== "user" && role !== "assistant") return undefined;
	const text = role === "user" ? extractUserText(msg) : extractAssistantText(msg as AssistantMessage);
	if (!hasSubstantiveContent(text)) return undefined;
	return { role, content: text, timestamp: entry.timestamp };
}

/**
 * Count user turns exactly as `extractMessages(sessionManager).filter(m => m.role === "user").length`,
 * without extracting assistant text or allocating the message list. Not memoized: messages may be
 * rewritten in place (e.g. image stripping), so each call re-inspects current content.
 */
export function countUserTurns(sessionManager: ReadonlySessionManagerLike): number {
	let count = 0;
	for (const entry of sessionManager.getEntries()) {
		if (isUserTurn(entry)) count++;
	}
	return count;
}

/** Whether `entry` is a user message that counts as a user turn: its text holds a letter or a digit. */
export function isUserTurn(entry: SessionEntry): boolean {
	return (
		entry.type === "message" && entry.message.role === "user" && hasSubstantiveContent(extractUserText(entry.message))
	);
}

function extractUserText(msg: { content: unknown }): string {
	const content = msg.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const maybeText = block as { type?: unknown; text?: unknown };
		if (maybeText.type === "text" && typeof maybeText.text === "string") {
			parts.push(maybeText.text);
		}
	}
	return parts.join("\n");
}

function extractAssistantText(msg: AssistantMessage): string {
	const parts: string[] = [];
	for (const block of msg.content) {
		if (block.type === "text" && block.text) parts.push(block.text);
	}
	return parts.join("\n");
}

/** Each configured `hindsight.retainExcludePatterns` list, compiled once. */
const compiledPatterns = new WeakMap<readonly string[], RegExp[]>();

function compilePatterns(patterns: readonly string[]): RegExp[] {
	let compiled = compiledPatterns.get(patterns);
	if (compiled) return compiled;
	compiled = [];
	for (const source of patterns) {
		try {
			compiled.push(new RegExp(source, "gm"));
		} catch (err) {
			logger.warn("Hindsight: retain exclude pattern does not compile; ignoring it", {
				pattern: source,
				error: String(err),
			});
		}
	}
	compiledPatterns.set(patterns, compiled);
	return compiled;
}

/**
 * `text` with every match of each of `patterns` cut, in list order, then trimmed. Each pattern is
 * a regular-expression source compiled with flags `gm`; one that does not compile is logged once
 * for the list and ignored.
 */
export function cutExcludedText(text: string, patterns: readonly string[]): string {
	let rest = text;
	for (const pattern of compilePatterns(patterns)) rest = rest.replace(pattern, "");
	return rest.trim();
}

/** A file one tool call touched: `changed` when the call wrote or edited it, else it only read it. */
export interface FileTouch {
	file: string;
	changed: boolean;
}

/** One `message` entry as the append mode reads it. */
export interface AppendEntryRecord {
	entryId: string;
	/** Position of the entry in `entries`, the session file's order. */
	index: number;
	/** A user message that counts as a user turn, as {@link countUserTurns} counts it, whatever the cut left. */
	userTurn: boolean;
	/** Its turns after the cut: a user's text, or an assistant's text and one `action` turn per tool call; may be empty. */
	messages: HindsightMessage[];
	/** Each file its tool calls changed (from their results) or read, relative to the working directory, in call order. */
	touches: FileTouch[];
}

/**
 * At most `max` of the files that `records`' tool calls touched: those they changed, in the order
 * first changed, then those they only read, the most read first and ties by first read.
 */
export function windowEntityFiles(records: readonly AppendEntryRecord[], max: number): string[] {
	const changed = new Set<string>();
	const reads = new Map<string, { count: number; first: number }>();
	for (const touch of records.flatMap(record => record.touches)) {
		if (touch.changed) {
			changed.add(touch.file);
			continue;
		}
		const read = reads.get(touch.file);
		if (read) read.count++;
		else reads.set(touch.file, { count: 1, first: reads.size });
	}
	const onlyRead = [...reads]
		.filter(([file]) => !changed.has(file))
		.sort(([, a], [, b]) => b.count - a.count || a.first - b.first)
		.map(([file]) => file);
	return [...changed, ...onlyRead].slice(0, max);
}

export interface AppendExtractOptions {
	/** The session's working directory; paths under it are written relative to it. */
	cwd: string;
	/** `hindsight.retainExcludePatterns`. */
	excludePatterns: readonly string[];
	/** The session's edit mode (`resolveEditMode`), which reads an `edit` call's argument paths. */
	editMode: EditModeSetting;
}

/** Tools that search: their action names the pattern and the path, never a match. */
const SEARCH_TOOLS: Record<string, true> = { grep: true, glob: true, find: true, ast_grep: true };
/** Tools whose result names the files the call changed; every other tool's files were only read. */
const CHANGING_TOOLS: Record<string, true> = { write: true, edit: true, ast_edit: true };
/** Argument fields that name an unknown tool's target, first match wins. */
const TARGET_FIELDS = ["file_path", "path", "notebook_path", "url", "name", "id"];
const MAX_TARGET_CHARS = 100;

/**
 * The `user` and `assistant` message entries of `entries` from index `from` on, each read once
 * in order. A user message gives its text; an assistant message its text parts joined as one
 * `assistant` turn, then one `action` turn for each tool call, in block order, so an entry with
 * tool calls and no text still gives its actions. A tool result's text is never read: only the
 * structured paths of its `details` name what a call changed, from the results at index
 * `resultsFrom` on. Every text is cut with `excludePatterns`; a message left with nothing is left
 * out, and its entry still counts.
 */
export function extractAppendRecords(
	entries: readonly SessionEntry[],
	from: number,
	options: AppendExtractOptions,
	resultsFrom: number = from,
): AppendEntryRecord[] {
	const results = new Map<string, ToolResultMessage>();
	for (let index = resultsFrom; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "message" && entry.message.role === "toolResult") {
			results.set(entry.message.toolCallId, entry.message);
		}
	}
	const records: AppendEntryRecord[] = [];
	for (let index = from; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text = extractUserText(msg);
			const content = cutExcludedText(text, options.excludePatterns);
			records.push({
				entryId: entry.id,
				index,
				userTurn: hasSubstantiveContent(text),
				messages: hasSubstantiveContent(content) ? [{ role: "user", content, timestamp: entry.timestamp }] : [],
				touches: [],
			});
		} else if (msg.role === "assistant") {
			const messages: HindsightMessage[] = [];
			const touches: FileTouch[] = [];
			const content = cutExcludedText(extractAssistantText(msg), options.excludePatterns);
			if (hasSubstantiveContent(content)) messages.push({ role: "assistant", content, timestamp: entry.timestamp });
			for (const block of msg.content) {
				if (block.type !== "toolCall") continue;
				const action = describeToolCall(block, results.get(block.id), options);
				messages.push({ role: "action", content: action.text, timestamp: entry.timestamp });
				const changed = CHANGING_TOOLS[block.name] === true;
				touches.push(...action.files.map(file => ({ file, changed })));
			}
			records.push({ entryId: entry.id, index, userTurn: false, messages, touches });
		}
	}
	return records;
}

/** `<tool> <targets>` for one tool call, and the files it changed or read. */
function describeToolCall(
	call: ToolCall,
	result: ToolResultMessage | undefined,
	options: AppendExtractOptions,
): { text: string; files: string[] } {
	const args: Record<string, unknown> = isRecord(call.arguments) ? call.arguments : {};
	const details = isRecord(result?.details) ? result.details : {};
	const relative = (target: string) => relativeTo(options.cwd, target);
	let targets: string[];
	let files: string[] = [];
	switch (call.name) {
		case "write": {
			files = !details.touchesNoFiles ? stringsOf([details.resolvedPath]).map(relative) : [];
			targets = files.length > 0 ? files : stringsOf([args.path]).map(relative);
			break;
		}
		case "edit": {
			files = editedFiles(details).map(relative);
			targets = files.length > 0 ? files : editArgumentPaths(options.editMode, args).map(relative);
			break;
		}
		case "ast_edit": {
			files = details.applied === true && Array.isArray(details.files) ? stringsOf(details.files).map(relative) : [];
			targets = files.length > 0 ? files : Array.isArray(args.paths) ? stringsOf(args.paths).map(relative) : [];
			break;
		}
		case "read": {
			targets = typeof args.path === "string" ? [relative(splitPathAndSel(args.path).path)] : [];
			files = targets;
			break;
		}
		default: {
			if (SEARCH_TOOLS[call.name] === true || "pattern" in args || "query" in args) {
				const pattern = stringsOf([args.pattern, args.pat, args.query]).slice(0, 1);
				targets = [...pattern, ...stringsOf([args.path]).map(relative)];
			} else if (call.name === "bash" || typeof args.command === "string") {
				// Cut before the cap, so that a left-out text longer than the cap is matched whole.
				targets = stringsOf([args.command]).map(command =>
					cutExcludedText(command, options.excludePatterns).slice(0, MAX_TARGET_CHARS),
				);
			} else {
				const target = stringsOf(TARGET_FIELDS.map(field => args[field]))[0];
				targets = target === undefined ? [] : [relative(target.split("\n")[0].slice(0, MAX_TARGET_CHARS))];
			}
		}
	}
	const rendered = cutExcludedText([...new Set(targets)].join(", "), options.excludePatterns);
	const named = [...new Set(files)].filter(
		file => !file.includes("://") && cutExcludedText(file, options.excludePatterns) === file,
	);
	return { text: rendered ? `${call.name} ${rendered}` : call.name, files: named };
}

/** The paths an `edit` result names as changed: each file with a diff, and both ends of a move. */
function editedFiles(details: Record<string, unknown>): string[] {
	const changed: string[] = [];
	const addChange = (result: Record<string, unknown>) => {
		if (typeof result.diff !== "string" || result.diff === "") return;
		changed.push(...stringsOf([result.sourcePath, result.path, result.move]));
	};
	addChange(details);
	if (Array.isArray(details.perFileResults)) {
		for (const result of details.perFileResults) if (isRecord(result)) addChange(result);
	}
	return changed;
}

/** The paths an `edit` call's arguments name, read as the session's edit mode reads them. */
function editArgumentPaths(editMode: EditModeSetting, args: Record<string, unknown>): string[] {
	try {
		return editInspect(editMode, JSON.stringify(args)).paths;
	} catch {
		return [];
	}
}

function stringsOf(values: readonly unknown[]): string[] {
	return values.filter((value): value is string => typeof value === "string" && value !== "");
}

/** `target` relative to `cwd` when it is a path under it; any other target as it is. */
function relativeTo(cwd: string, target: string): string {
	if (target.includes("://") || !path.isAbsolute(target)) return target;
	const relative = path.relative(cwd, target);
	return relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? target : relative;
}
