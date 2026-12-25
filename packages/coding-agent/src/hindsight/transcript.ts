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
import { messageEstimateVersion } from "@oh-my-pi/pi-agent-core/compaction";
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
	return extractMessagesFrom(sessionManager.getEntries(), 0);
}

/** {@link extractMessages} of `entries[from…]`: the entries before `from` are not read. */
export function extractMessagesFrom(entries: readonly SessionEntry[], from: number): HindsightMessage[] {
	const messages: HindsightMessage[] = [];
	for (let index = from; index < entries.length; index++) {
		const message = toHindsightMessage(entries[index]!);
		if (message) messages.push(message);
	}
	return messages;
}

/** A message {@link extractMessages} keeps, with the id of the session entry it came from. */
export interface HindsightMessageEntry {
	entryId: string;
	message: HindsightMessage;
}

/**
 * The message {@link extractMessages} keeps from `entries[index]`, with that entry's id;
 * undefined for an entry it leaves out. Reads no other entry, so a reader walking back
 * from the newest entry reads only the entries it reaches.
 */
export function messageEntryAt(entries: readonly SessionEntry[], index: number): HindsightMessageEntry | undefined {
	const entry = entries[index]!;
	const message = toHindsightMessage(entry);
	return message ? { entryId: entry.id, message } : undefined;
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
 * Whether each user message counts as a turn, with the message's estimate
 * version when it was judged: every in-place rewrite of a message (image
 * stripping, an elided block) bumps that version, so only a rewritten message
 * is read again. A message whose body was moved out of memory would
 * otherwise be read back on every count.
 */
const userTurnVerdicts = new WeakMap<object, { version: number; counts: boolean }>();

/**
 * Count user turns exactly as `extractMessages(sessionManager).filter(m => m.role === "user").length`,
 * without extracting assistant text or allocating the message list. Each user
 * message's text is read once per rewrite; later counts reuse its verdict.
 */
export function countUserTurns(sessionManager: ReadonlySessionManagerLike): number {
	let count = 0;
	for (const entry of sessionManager.getEntries()) {
		if (isUserTurn(entry)) count++;
	}
	return count;
}

/**
 * A copy of `into` with the estimate version of each user and assistant message of `entries[from…through]` whose
 * version is not 0, by entry id; read without materializing cold bodies. Every in-place rewrite of a message bumps its
 * version, so a transcript cache that keeps them sees the rewrite ({@link sameMessageVersions}).
 */
export function messageVersions(
	entries: readonly SessionEntry[],
	from: number,
	through: number,
	into?: ReadonlyMap<string, number>,
): Map<string, number> {
	const versions = new Map(into);
	for (let index = from; index <= through; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		const version = messageEstimateVersion(entry.message);
		if (version !== 0) versions.set(entry.id, version);
	}
	return versions;
}

/**
 * Whether each user and assistant message of `entries[from…through]` has the estimate version `versions` holds for it,
 * 0 where it holds none ({@link messageVersions}); read without materializing cold bodies.
 */
export function sameMessageVersions(
	entries: readonly SessionEntry[],
	from: number,
	through: number,
	versions: ReadonlyMap<string, number>,
): boolean {
	for (let index = from; index <= through; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		if (messageEstimateVersion(entry.message) !== (versions.get(entry.id) ?? 0)) return false;
	}
	return true;
}

/**
 * Whether `entry` is a user message that counts as a user turn: its text holds a letter or a
 * digit. The verdict is kept per message and estimate version ({@link userTurnVerdicts}).
 */
export function isUserTurn(entry: SessionEntry): boolean {
	if (entry.type !== "message" || entry.message.role !== "user") return false;
	const message = entry.message;
	const version = messageEstimateVersion(message);
	let verdict = userTurnVerdicts.get(message);
	if (verdict?.version !== version) {
		verdict = { version, counts: hasSubstantiveContent(extractUserText(message)) };
		userTurnVerdicts.set(message, verdict);
	}
	return verdict.counts;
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

const patternDigests = new WeakMap<readonly string[], string>();

function patternsDigest(patterns: readonly string[]): string {
	let digest = patternDigests.get(patterns);
	if (digest === undefined) {
		digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(patterns)).digest("hex");
		patternDigests.set(patterns, digest);
	}
	return digest;
}

const cutTexts = new WeakMap<SessionEntry, { digest: string; text: string; cut: string }>();

function cutEntryText(entry: SessionEntry, text: string, patterns: readonly string[]): string {
	if (compilePatterns(patterns).length === 0) return text.trim();
	const digest = patternsDigest(patterns);
	const kept = cutTexts.get(entry);
	if (kept?.digest === digest && kept.text === text) return kept.cut;
	const cut = cutExcludedText(text, patterns);
	cutTexts.set(entry, { digest, text, cut });
	return cut;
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
	/** The files its tool calls changed (from their results) or read, relative to the working directory. */
	files: string[];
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
/** Argument fields that name an unknown tool's target, first match wins. */
const TARGET_FIELDS = ["file_path", "path", "notebook_path", "url", "name", "id"];
const MAX_TARGET_CHARS = 100;

/** What {@link extractAppendRecords} reads of one tool call, before the join with the call's newest result. */
export interface AppendCallPart {
	id: string;
	name: string;
	/** The targets its arguments name: what its action names where its result names no file. */
	targets: string[];
}

/** What {@link extractAppendRecords} reads of one tool result: the files it names, for each tool that reads them. */
export interface AppendResultPart {
	kind: "result";
	callId: string;
	write: string[];
	edit: string[];
	astEdit: string[];
}

/** What {@link extractAppendRecords} reads of one entry, before the join of calls and results; undefined for others. */
export type AppendEntryPart =
	| { kind: "user"; entryId: string; userTurn: boolean; messages: HindsightMessage[] }
	| {
			kind: "assistant";
			entryId: string;
			timestamp: HindsightMessage["timestamp"];
			text: HindsightMessage | undefined;
			calls: AppendCallPart[];
	  }
	| AppendResultPart;

/**
 * The parts a reader that keeps an entry without its body computed from the entry's body, by the options it read them
 * under ({@link rememberAppendEntryPart}).
 */
const rememberedParts = new WeakMap<object, { options: AppendExtractOptions; part: AppendEntryPart | undefined }>();

/**
 * Keep `part`, the {@link appendEntryPart} of an entry's whole body under `options`, for `entry`, a copy of that entry
 * without the body: {@link extractAppendRecords} then reads `entry` as it reads the whole one.
 */
export function rememberAppendEntryPart(
	entry: SessionEntry,
	options: AppendExtractOptions,
	part: AppendEntryPart | undefined,
): void {
	rememberedParts.set(entry, { options, part });
}

/**
 * What {@link extractAppendRecords} reads of `entry` under `options`. A message's cut text is kept for `entry` and the
 * content of `options.excludePatterns`, and served again only for the same text: a body changed in place is cut again.
 */
export function appendEntryPart(entry: SessionEntry, options: AppendExtractOptions): AppendEntryPart | undefined {
	const remembered = rememberedParts.get(entry);
	if (remembered) {
		const kept = remembered.options;
		if (
			kept.cwd !== options.cwd ||
			kept.editMode !== options.editMode ||
			kept.excludePatterns.length !== options.excludePatterns.length ||
			kept.excludePatterns.some((pattern, index) => pattern !== options.excludePatterns[index])
		) {
			throw new Error("An entry kept without its body was read under other append options");
		}
		return remembered.part;
	}
	if (entry.type !== "message") return undefined;
	const msg = entry.message;
	if (msg.role === "user") {
		const text = extractUserText(msg);
		const content = cutEntryText(entry, text, options.excludePatterns);
		return {
			kind: "user",
			entryId: entry.id,
			userTurn: hasSubstantiveContent(text),
			messages: hasSubstantiveContent(content) ? [{ role: "user", content, timestamp: entry.timestamp }] : [],
		};
	}
	if (msg.role === "assistant") {
		const content = cutEntryText(entry, extractAssistantText(msg), options.excludePatterns);
		const calls: AppendCallPart[] = [];
		for (const block of msg.content) {
			if (block.type === "toolCall") calls.push(callPart(block, options));
		}
		return {
			kind: "assistant",
			entryId: entry.id,
			timestamp: entry.timestamp,
			text: hasSubstantiveContent(content) ? { role: "assistant", content, timestamp: entry.timestamp } : undefined,
			calls,
		};
	}
	if (msg.role === "toolResult") return resultPart(msg, options);
	return undefined;
}

/**
 * The `user` and `assistant` message entries of `entries` from index `from` on, each read once
 * in order. A user message gives its text; an assistant message its text parts joined as one
 * `assistant` turn, then one `action` turn for each tool call, in block order, so an entry with
 * tool calls and no text still gives its actions. A tool result's text is never read: only the
 * structured paths of its `details` name what a call changed, from the newest result of each call
 * at index `resultsFrom` on. Every text is cut with `excludePatterns`; a message left with nothing
 * is left out, and its entry still counts.
 */
export function extractAppendRecords(
	entries: readonly SessionEntry[],
	from: number,
	options: AppendExtractOptions,
	resultsFrom: number = from,
): AppendEntryRecord[] {
	const results = new Map<string, AppendResultPart>();
	// Only a tool result gives a result part: no other body before `from` is read.
	for (let index = resultsFrom; index < entries.length; index++) {
		const entry = entries[index]!;
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const part = appendEntryPart(entry, options);
		if (part?.kind === "result") results.set(part.callId, part);
	}
	const records: AppendEntryRecord[] = [];
	for (let index = from; index < entries.length; index++) {
		const part = appendEntryPart(entries[index]!, options);
		if (part?.kind === "user") {
			records.push({ entryId: part.entryId, index, userTurn: part.userTurn, messages: part.messages, files: [] });
		} else if (part?.kind === "assistant") {
			const messages: HindsightMessage[] = part.text ? [part.text] : [];
			const files: string[] = [];
			for (const call of part.calls) {
				const action = describeAppendCall(call, results.get(call.id), options);
				messages.push({ role: "action", content: action.text, timestamp: part.timestamp });
				files.push(...action.files);
			}
			records.push({ entryId: part.entryId, index, userTurn: false, messages, files });
		}
	}
	return records;
}

/** What a call's arguments name, read as {@link describeAppendCall} reads them. */
function callPart(call: ToolCall, options: AppendExtractOptions): AppendCallPart {
	const args: Record<string, unknown> = isRecord(call.arguments) ? call.arguments : {};
	const relative = (target: string) => relativeTo(options.cwd, target);
	let targets: string[];
	switch (call.name) {
		case "write":
			targets = stringsOf([args.path]).map(relative);
			break;
		case "edit":
			targets = editArgumentPaths(options.editMode, args).map(relative);
			break;
		case "ast_edit":
			targets = Array.isArray(args.paths) ? stringsOf(args.paths).map(relative) : [];
			break;
		case "read":
			targets = typeof args.path === "string" ? [relative(splitPathAndSel(args.path).path)] : [];
			break;
		default:
			if (SEARCH_TOOLS[call.name] === true || "pattern" in args || "query" in args) {
				const pattern = stringsOf([args.pattern, args.pat, args.query]).slice(0, 1);
				targets = [...pattern, ...stringsOf([args.path]).map(relative)];
			} else if (call.name === "bash" || typeof args.command === "string") {
				targets = stringsOf([args.command]);
			} else {
				const target = stringsOf(TARGET_FIELDS.map(field => args[field]))[0];
				targets = target === undefined ? [] : [relative(target.split("\n")[0].slice(0, MAX_TARGET_CHARS))];
			}
	}
	return { id: call.id, name: call.name, targets };
}

/** The files a result's `details` name, for each tool whose call reads them. */
function resultPart(result: ToolResultMessage, options: AppendExtractOptions): AppendResultPart {
	const details = isRecord(result.details) ? result.details : {};
	const relative = (target: string) => relativeTo(options.cwd, target);
	return {
		kind: "result",
		callId: result.toolCallId,
		write: !details.touchesNoFiles ? stringsOf([details.resolvedPath]).map(relative) : [],
		edit: editedFiles(details).map(relative),
		astEdit: details.applied === true && Array.isArray(details.files) ? stringsOf(details.files).map(relative) : [],
	};
}

/** `<tool> <targets>` for one tool call, and the files it changed or read. */
function describeAppendCall(
	call: AppendCallPart,
	result: AppendResultPart | undefined,
	options: AppendExtractOptions,
): { text: string; files: string[] } {
	let files: string[] = [];
	let targets = call.targets;
	switch (call.name) {
		case "write":
		case "edit":
		case "ast_edit":
			files = (call.name === "write" ? result?.write : call.name === "edit" ? result?.edit : result?.astEdit) ?? [];
			if (files.length > 0) targets = files;
			break;
		case "read":
			files = targets;
			break;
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
