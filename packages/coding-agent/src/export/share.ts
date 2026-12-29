/**
 * Session sharing.
 *
 * The session JSON is gzipped and sealed with a fresh AES-256-GCM key
 * (`[12B IV][ciphertext+tag]`, same layout as collab frames), then pushed to
 * one of two stores, chosen by `share.store`:
 *
 *   1. The share server (default — `POST <serverUrl>` → `{"id":"…"}`), capped
 *      at 1 MB; oversized sessions are truncated (images first, then long
 *      strings, then oldest entries) until the sealed blob fits.
 *   2. A secret GitHub gist (`store: "gist"`, when an authenticated `gh`
 *      exists; falls back to the share server) holding base64 of the blob.
 *
 * Either way the link is `<serverUrl>/<id>#<base64url key>`. The viewer page
 * served there fetches the blob (gist ids are hex; server ids never are),
 * decrypts with the fragment key — which never leaves the browser — and
 * renders the same template as `/export`.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentState } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { dropToolCallReasoningDetail } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { dropReasoningDetailsEnvelopes } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import {
	$which,
	ContainerPath,
	isNonNullObject,
	isRecord,
	logger,
	type NestedWalk,
	runNested,
} from "@oh-my-pi/pi-utils";
import { DEFAULT_SHARE_URL } from "@oh-my-pi/pi-wire";
import { $ } from "bun";
import { obfuscateToolArguments } from "../secrets/message-transform";
import type { JsonValue, SecretObfuscator } from "../secrets/obfuscator";
import { SecretValueSet } from "../secrets/placeholder";
import { collectJsonRegexSecretValues, mapJsonStrings } from "../secrets/placeholder-scan";
import { SYSTEM_PROMPT_CUSTOM_TYPE } from "../session/append-only-system-prompt";
import { type SessionEntry, type SessionHeader, TITLE_CHANGE_ENTRY_TYPE } from "../session/session-entries";
import { isBlobRef } from "../session/blob-store";
import type { SessionManager } from "../session/session-manager";
import type { OutputMeta } from "../tools/output-meta-format";
import type { SubSession } from "../session/sub-sessions";
import { buildSessionData, type SessionData } from "./html";
import { jsonTextPieces, type PayloadPreparation } from "./html/payload";

export { DEFAULT_SHARE_URL };

/** Hard cap for blobs accepted by the share server (mirrors relay shareMaxBytes). */
export const SERVER_MAX_SEALED_BYTES = 1_000_000;
/** Gist raw fetches cap at 10 MB; keep base64 (×4/3) comfortably under it. */
const GIST_MAX_SEALED_BYTES = 5_000_000;

const IV_LENGTH = 12;
const SHARE_KEY_BYTES = 32;
/** The viewer picks the gist file by this suffix. */
const GIST_FILENAME = "session.ompshare.txt";
/** Gist ids are hex; the relay never issues pure-hex ids, so the viewer can route on shape. */
const GIST_ID_RE = /^[0-9a-f]{20,64}$/;

/** Progressively harsher per-string caps applied when the sealed blob is over budget. */
const TEXT_CAPS = [32_768, 8_192, 2_048, 512];
/** 1×1 transparent GIF; stands in for stripped data-URL images so <img> tags stay valid. */
const BLANK_IMAGE_DATA_URL = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
const IMAGE_OMITTED_TEXT = "[image omitted from share]";

export type ShareStore = "blob" | "gist";

export interface ShareSessionOptions {
	/** Share server/viewer base URL; defaults to {@link DEFAULT_SHARE_URL}. */
	serverUrl?: string;
	/**
	 * Where to upload the sealed blob. `"blob"` (default) posts to the share
	 * server; `"gist"` pushes to a secret GitHub gist first (needs an
	 * authenticated `gh`) and falls back to the server.
	 */
	store?: ShareStore;
	/** Agent state for system prompt + tool descriptions in the snapshot. */
	state?: AgentState;
	/**
	 * Redacts the snapshot before sealing via a typed, per-field walk over the
	 * session (header title/cwd, system prompt, tool descriptions, entry summaries,
	 * labels, and message text — including tool-result output and `@file` mentions),
	 * so secrets that landed in persisted entries (tool outputs reading .env, etc.)
	 * never leave the machine. Inline image bytes are preserved (size-trimmed
	 * separately); opaque provider-replay blobs (`providerPayload`,
	 * `redactedThinking`, `compaction.preserveData`) and untyped extension payloads
	 * (`details`/`data`/`outputSchema`) are dropped rather than walked. Pass
	 * undefined to skip redaction entirely.
	 */
	obfuscator?: SecretObfuscator;
}

export interface ShareSessionResult {
	/** Viewer link: `<serverUrl>/<id>#<key>`. */
	url: string;
	method: "gist" | "server";
	/** Underlying gist URL (gist method only). */
	gistUrl?: string;
	/** True when content was trimmed to fit the upload budget. */
	truncated: boolean;
	sealedBytes: number;
}

/** Build the snapshot that gets sealed and uploaded, redacted when an obfuscator is provided. */
export function buildShareSnapshot(sm: SessionManager, options?: ShareSessionOptions): SessionData {
	const data = buildSessionData(sm, options?.state);
	const obfuscator = options?.obfuscator?.hasSecrets() ? options.obfuscator : undefined;
	omitShareReplayProvenance(data, obfuscator !== undefined);
	return obfuscator ? redactSessionDataForShare(obfuscator, data) : data;
}

function omitShareReplayProvenance(data: SessionData, obfuscated: boolean): void {
	// The viewer does not need local replay provenance. Replace entries in the snapshot's array, not in the journal.
	for (let index = 0; index < data.entries.length; index++) {
		const entry = data.entries[index];
		if (entry.type === "message" && entry.message.role === "assistant") {
			if (!Object.hasOwn(entry.message, "responsesReasoningEpoch")) continue;
			const { responsesReasoningEpoch: _localEpoch, ...message } = entry.message;
			data.entries[index] = { ...entry, message };
		} else if (!obfuscated && entry.type === "custom" && entry.customType === SYSTEM_PROMPT_CUSTOM_TYPE) {
			// Obfuscated shares already drop custom entry data without reading it from cold storage.
			const prompt = entry.data;
			if (!isRecord(prompt) || !Object.hasOwn(prompt, "reasoningBoundary")) continue;
			const { reasoningBoundary: _localBoundary, ...sharedPrompt } = prompt;
			data.entries[index] = { ...entry, data: sharedPrompt };
		}
	}
}

interface ShareArgumentsContext {
	values: SecretValueSet;
	sharedValues: ReadonlySet<string>;
}

type ShareEntryPreparer = (entry: SessionEntry) => Promise<SessionEntry>;

function hasBlobReference(value: object): boolean {
	const pending: object[] = [value];
	const seen = new Set<object>();
	while (pending.length > 0) {
		const current = pending.pop()!;
		if (seen.has(current)) continue;
		seen.add(current);
		for (const key in current) {
			const item: unknown = Reflect.get(current, key);
			if (typeof item === "string" && isBlobRef(item)) return true;
			if (typeof item === "object" && item !== null) pending.push(item);
		}
	}
	return false;
}

async function collectShareArguments(
	sm: SessionManager,
	data: SessionData,
	o: SecretObfuscator,
): Promise<ShareArgumentsContext> {
	const values = new SecretValueSet();
	for (const entry of data.entries) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		for (const block of entry.message.content) {
			if (block.type !== "toolCall" || !hasBlobReference(block.arguments)) continue;
			const [resolved] = await sm.resolveReadOnlyImages([{ arguments: block.arguments }]);
			for (const value of collectJsonRegexSecretValues(o, resolved!.arguments as JsonValue)) values.add(value);
		}
	}
	return { values, sharedValues: values };
}

function redactResolvedShareArguments(
	o: SecretObfuscator,
	source: SessionEntry,
	resolved: SessionEntry,
	values: ReadonlySet<string>,
): SessionEntry {
	if (
		source.type !== "message" ||
		source.message.role !== "assistant" ||
		resolved.type !== "message" ||
		resolved.message.role !== "assistant"
	) {
		return resolved;
	}
	const sourceContent = source.message.content;
	let changed = false;
	const content = resolved.message.content.map((block, index) => {
		const original = sourceContent[index];
		if (block.type !== "toolCall" || original?.type !== "toolCall" || !hasBlobReference(original.arguments)) {
			return block;
		}
		changed = true;
		return { ...block, arguments: obfuscateToolArguments(o, block.arguments, values) };
	});
	return changed ? { ...resolved, message: { ...resolved.message, content } } : resolved;
}

function collectShareRegexSecretValues(
	o: SecretObfuscator,
	data: SessionData,
	argumentsContext?: ShareArgumentsContext,
): SecretValueSet {
	const values = new SecretValueSet(argumentsContext?.values);
	const add = (value: string | undefined): void => {
		if (value === undefined) return;
		for (const secretValue of o.collectRegexSecretValuesForObfuscation(value)) {
			values.add(secretValue);
		}
	};
	const addContent = (content: string | (TextContent | ImageContent)[]): void => {
		if (typeof content === "string") {
			add(content);
			return;
		}
		for (const block of content) {
			if (block.type === "text") add(block.text);
		}
	};
	const addOutputMeta = (meta: OutputMeta | undefined): void => {
		if (!meta) return;
		add(meta.source?.value);
		add(meta.minimized?.filter);
		if (!meta.diagnostics) return;
		add(meta.diagnostics.summary);
		for (const message of meta.diagnostics.messages) add(message);
	};
	const addMessage = (message: AgentMessage): void => {
		switch (message.role) {
			case "user":
			case "developer":
			case "custom":
			case "hookMessage":
			case "toolResult":
				addContent(message.content as string | (TextContent | ImageContent)[]);
				return;
			case "assistant":
				add(message.errorMessage);
				add(message.errorDisplayMessage);
				for (const block of message.content) {
					if (block.type === "text") add(block.text);
					else if (block.type === "thinking") add(block.thinking);
					else if (block.type === "toolCall") {
						if (!argumentsContext || !hasBlobReference(block.arguments)) {
							for (const value of collectJsonRegexSecretValues(o, block.arguments as JsonValue))
								values.add(value);
						}
						add(block.intent);
						add(block.rawBlock);
					}
				}
				return;
			case "bashExecution":
				add(message.command);
				add(message.output);
				addOutputMeta(message.meta);
				return;
			case "pythonExecution":
				add(message.code);
				add(message.output);
				addOutputMeta(message.meta);
				return;
			case "branchSummary":
				add(message.summary);
				return;
			case "compactionSummary":
				add(message.summary);
				add(message.shortSummary);
				if (message.blocks) addContent(message.blocks);
				return;
			case "fileMention":
				for (const file of message.files) {
					add(file.path);
					add(file.content);
				}
				return;
			default:
				return;
		}
	};
	const addEntry = (entry: SessionEntry): void => {
		switch (entry.type) {
			case "message":
				addMessage(entry.message);
				return;
			case "compaction":
				add(entry.summary);
				add(entry.shortSummary);
				return;
			case "branch_summary":
				add(entry.summary);
				return;
			case "custom_message":
				addContent(entry.content);
				return;
			case "session_init":
				for (const block of [entry.systemPrompt].flat()) add(block);
				for (const block of entry.livePromptBuild?.build ?? []) add(block);
				add(entry.task);
				return;
			case "label":
				add(entry.label);
				return;
			case TITLE_CHANGE_ENTRY_TYPE:
				add(entry.title);
				add(entry.previousTitle);
				add(entry.trigger);
				return;
			default:
				return;
		}
	};
	const addHeader = (header: SessionHeader | null): void => {
		if (!header) return;
		add(header.title);
		add(header.cwd);
		for (const previousSessionFile of header.previousSessionFiles ?? []) add(previousSessionFile);
	};

	addHeader(data.header);
	add(data.systemPrompt);
	for (const tool of data.tools ?? []) add(tool.description);
	for (const entry of data.entries) addEntry(entry);
	for (const sub of Object.values(data.subSessions ?? {})) {
		addHeader(sub.header);
		for (const entry of sub.entries) addEntry(entry);
	}
	return values;
}

function redactShareHeader(
	o: SecretObfuscator,
	header: SessionHeader | null,
	sharedRegexSecretValues: ReadonlySet<string>,
): SessionHeader | null {
	if (!header) return header;
	return {
		...header,
		title: header.title === undefined ? undefined : o.obfuscate(header.title, sharedRegexSecretValues),
		cwd: o.obfuscate(header.cwd, sharedRegexSecretValues),
		previousSessionFiles: header.previousSessionFiles?.map(previousSessionFile =>
			o.obfuscate(previousSessionFile, sharedRegexSecretValues),
		),
	};
}

function redactSessionDataForShare(
	o: SecretObfuscator,
	data: SessionData,
	argumentsContext?: ShareArgumentsContext,
): SessionData {
	return o.batch(() => redactSessionDataBatch(o, data, argumentsContext));
}

function redactSessionDataBatch(
	o: SecretObfuscator,
	data: SessionData,
	argumentsContext?: ShareArgumentsContext,
): SessionData {
	const sharedRegexSecretValues = collectShareRegexSecretValues(o, data, argumentsContext);
	if (argumentsContext) argumentsContext.sharedValues = sharedRegexSecretValues;
	const redacted: SessionData = {
		...data,
		header: redactShareHeader(o, data.header, sharedRegexSecretValues),
		systemPrompt:
			data.systemPrompt === undefined ? undefined : o.obfuscate(data.systemPrompt, sharedRegexSecretValues),
		tools: data.tools?.map(tool => ({
			...tool,
			description: o.obfuscate(tool.description, sharedRegexSecretValues),
		})),
		entries: data.entries.map(entry => redactShareEntry(o, entry, sharedRegexSecretValues, argumentsContext)),
		subSessions: data.subSessions
			? Object.fromEntries(
					Object.entries(data.subSessions).map(([key, sub]) => [
						key,
						redactShareSubSession(o, sub, sharedRegexSecretValues, argumentsContext),
					]),
				)
			: data.subSessions,
	};
	return maskEveryShareString(o, redacted, sharedRegexSecretValues, shareKeptWhole(redacted));
}

/**
 * Keys whose value the transcript is linked by: masking one would break the share viewer's reading
 * of the session, and none of them holds conversation text. `id`, `parentId`, `leafId`, `targetId`
 * and `toolCallId` link entries to each other; `type`, `role` and `customType` choose how an entry
 * is read; `agentId` and `parent` name a sub-session the viewer looks up by name; `timestamp` is a
 * date.
 */
const SHARE_LINKING_KEYS: Record<string, true> = {
	type: true,
	role: true,
	id: true,
	parentId: true,
	leafId: true,
	targetId: true,
	toolCallId: true,
	timestamp: true,
	customType: true,
	agentId: true,
	parent: true,
};

/**
 * The image blocks and tool-call arguments that stand in the content of `value`, by identity:
 * {@link maskEveryShareString} leaves exactly these alone, so a record elsewhere that only calls
 * itself an image or a tool call is masked like any other text.
 *
 * A message holds its content under `message`; a `custom_message` entry holds its own, and both
 * carry images the share uploads as they stand. Tool-call arguments are taken from message entries
 * alone, because only an assistant's content holds a real tool call; elsewhere such a record is
 * metadata, and the pass masks it.
 */
function shareKeptWhole(value: SessionData | SessionEntry): Set<object> {
	const kept = new Set<object>();
	const entries = "entries" in value ? value.entries : [value];
	const subSessions = "subSessions" in value ? Object.values(value.subSessions ?? {}) : [];
	for (const entry of [...entries, ...subSessions.flatMap(sub => sub.entries)]) {
		const isMessage = entry.type === "message";
		for (const block of shareContentBlocks(isMessage ? entry.message : entry)) {
			if (block === null || typeof block !== "object" || !("type" in block)) continue;
			if (block.type === "image") kept.add(block);
			else if (isMessage && block.type === "toolCall" && "arguments" in block) {
				const args = block.arguments;
				if (args !== null && typeof args === "object") kept.add(args);
			}
		}
	}
	return kept;
}

/** Where content blocks stand: an entry's or message's content, a summary's blocks and images, a mention's image. */
function* shareContentBlocks(holder: object): Generator<unknown> {
	for (const field of ["content", "blocks", "images", "retainedPrompts", "files"]) {
		const part = Reflect.get(holder, field);
		if (!Array.isArray(part)) continue;
		for (const item of part) {
			if (field !== "files") yield item;
			else if (item !== null && typeof item === "object" && "image" in item) yield item.image;
		}
	}
}

/**
 * The last pass over everything a share uploads: every string value is masked, whatever field holds
 * it, so a field no case above knows about cannot carry a secret out. The cases above still run:
 * they drop whole records the viewer never reads, and they mask text this pass leaves standing.
 * This runs on the redacted snapshot and on each entry the share prepares later (images resolved,
 * tool arguments redacted); after it, `sealToFit` only shortens or removes what it produced, and
 * nothing adds text. It walks with `mapJsonStrings`, which keeps its own stack, so a value nested
 * as deep as `JSON.parse` reads is masked where a recursive walk would stop.
 *
 * Left standing: the keys the transcript is linked by, by their own name and not a name every
 * object inherits; and `kept`, the image blocks whose bytes a share uploads as they stand, because
 * a regex that matched inside base64 would break the picture, and the tool-call arguments that
 * `obfuscateToolArguments` masks as the message is redacted above.
 */
function maskEveryShareString<T>(
	o: SecretObfuscator,
	value: T,
	sharedRegexSecretValues: ReadonlySet<string>,
	kept: ReadonlySet<object>,
): T {
	return mapJsonStrings(
		value as JsonValue,
		(text, key) =>
			typeof key === "string" && Object.hasOwn(SHARE_LINKING_KEYS, key)
				? text
				: o.obfuscate(text, sharedRegexSecretValues),
		container => kept.has(container),
	) as unknown as T;
}

function redactShareSubSession(
	o: SecretObfuscator,
	sub: SubSession,
	sharedRegexSecretValues: ReadonlySet<string>,
	argumentsContext?: ShareArgumentsContext,
): SubSession {
	return {
		...sub,
		header: redactShareHeader(o, sub.header, sharedRegexSecretValues),
		entries: sub.entries.map(entry => redactShareEntry(o, entry, sharedRegexSecretValues, argumentsContext)),
	};
}

function redactShareEntry(
	o: SecretObfuscator,
	entry: SessionEntry,
	sharedRegexSecretValues: ReadonlySet<string>,
	argumentsContext?: ShareArgumentsContext,
): SessionEntry {
	switch (entry.type) {
		case "message":
			return { ...entry, message: redactShareMessage(o, entry.message, sharedRegexSecretValues, argumentsContext) };
		case "compaction":
			return withFields(entry, {
				summary: o.obfuscate(entry.summary, sharedRegexSecretValues),
				shortSummary:
					entry.shortSummary === undefined ? undefined : o.obfuscate(entry.shortSummary, sharedRegexSecretValues),
				details: undefined,
				preserveData: undefined,
				// Revival-only state; it can hold copies of entries extensions wrote and the reducers' states.
				resume: undefined,
			});
		case "model_usage":
			return withFields(entry, {
				// What a side request was sent and answered; its usage stays.
				completion: undefined,
				judgment: undefined,
				errorMessage:
					entry.errorMessage === undefined ? undefined : o.obfuscate(entry.errorMessage, sharedRegexSecretValues),
			});
		case "branch_summary":
			return withFields(entry, { summary: o.obfuscate(entry.summary, sharedRegexSecretValues), details: undefined });
		case "custom_message":
			return withFields(entry, {
				content: redactShareContent(o, entry.content, sharedRegexSecretValues),
				details: undefined,
			});
		case "custom":
		case "mode_change":
			return withFields(entry, { data: undefined });
		case "session_init":
			return {
				...entry,
				systemPrompt:
					typeof entry.systemPrompt === "string"
						? o.obfuscate(entry.systemPrompt, sharedRegexSecretValues)
						: entry.systemPrompt.map(block => o.obfuscate(block, sharedRegexSecretValues)),
				task: o.obfuscate(entry.task, sharedRegexSecretValues),
				outputSchema: undefined,
				// Revival-only state; its item ids can carry user text.
				workPoolYieldItems: undefined,
				// Revival-only state; it repeats the task context, plan reference and agent prompt.
				spawnSpec: undefined,
				// Revival-only state; it can contain unredacted prompt blocks and held setting values.
				heldChangeBase: undefined,
				// Source locations are local presentation metadata and can expose private paths.
				systemPromptSources: undefined,
				// The live build a revive reads its instruction texts from: prompt blocks, redacted as `systemPrompt` is.
				livePromptBuild: entry.livePromptBuild && {
					promptDigest: entry.livePromptBuild.promptDigest,
					build: entry.livePromptBuild.build.map(block => o.obfuscate(block, sharedRegexSecretValues)),
				},
			};
		case "label":
			return {
				...entry,
				label: entry.label === undefined ? undefined : o.obfuscate(entry.label, sharedRegexSecretValues),
			};
		case TITLE_CHANGE_ENTRY_TYPE:
			return {
				...entry,
				title: o.obfuscate(entry.title, sharedRegexSecretValues),
				previousTitle:
					entry.previousTitle === undefined
						? undefined
						: o.obfuscate(entry.previousTitle, sharedRegexSecretValues),
				trigger: entry.trigger === undefined ? undefined : o.obfuscate(entry.trigger, sharedRegexSecretValues),
			};
		default:
			return entry;
	}
}

/**
 * `entry` with `fields` set, the fields and their order those of
 * `{ ...entry, ...fields }`, built without reading the values `fields`
 * replaces: on a cold entry that read parses the entry's record from the cold
 * store, only for the share to throw the value away.
 */
function withFields<T extends SessionEntry>(entry: T, fields: Readonly<Partial<NoInfer<T>>>): T {
	const result: [string, unknown][] = Object.keys(entry).map(key => [
		key,
		Object.hasOwn(fields, key) ? Reflect.get(fields, key) : Reflect.get(entry, key),
	]);
	for (const key of Object.keys(fields)) {
		if (!Object.hasOwn(entry, key)) result.push([key, Reflect.get(fields, key)]);
	}
	// `entry`'s own fields with those of `fields` set, which is what `T` allows of it.
	return Object.fromEntries(result) as unknown as T;
}

function redactShareContent(
	o: SecretObfuscator,
	content: string | (TextContent | ImageContent)[],
	sharedRegexSecretValues: ReadonlySet<string>,
): string | (TextContent | ImageContent)[] {
	if (typeof content === "string") return o.obfuscate(content, sharedRegexSecretValues);
	return content.map(block =>
		block.type === "text" ? { ...block, text: o.obfuscate(block.text, sharedRegexSecretValues) } : block,
	);
}

/** Redact freeform strings in tool output metadata (source path/URL, diagnostics, minimizer filter); numeric truncation info is preserved. */
function redactShareOutputMeta(
	o: SecretObfuscator,
	meta: OutputMeta | undefined,
	sharedRegexSecretValues: ReadonlySet<string>,
): OutputMeta | undefined {
	if (!meta) return meta;
	return {
		...meta,
		source: meta.source
			? { ...meta.source, value: o.obfuscate(meta.source.value, sharedRegexSecretValues) }
			: meta.source,
		diagnostics: meta.diagnostics
			? {
					summary: o.obfuscate(meta.diagnostics.summary, sharedRegexSecretValues),
					messages: meta.diagnostics.messages.map(message => o.obfuscate(message, sharedRegexSecretValues)),
				}
			: meta.diagnostics,
		minimized: meta.minimized
			? { ...meta.minimized, filter: o.obfuscate(meta.minimized.filter, sharedRegexSecretValues) }
			: meta.minimized,
	};
}

function redactShareMessage(
	o: SecretObfuscator,
	message: AgentMessage,
	sharedRegexSecretValues: ReadonlySet<string>,
	argumentsContext?: ShareArgumentsContext,
): AgentMessage {
	switch (message.role) {
		case "user":
		case "developer":
			return {
				...message,
				providerPayload: undefined,
				content: redactShareContent(o, message.content, sharedRegexSecretValues),
			} as AgentMessage;
		case "custom":
		case "hookMessage":
			return {
				...message,
				details: undefined,
				content: redactShareContent(o, message.content, sharedRegexSecretValues),
			} as AgentMessage;
		case "toolResult":
			return {
				...message,
				details: undefined,
				content: redactShareContent(o, message.content, sharedRegexSecretValues) as (TextContent | ImageContent)[],
			};
		case "assistant": {
			// Sessions written before omp kept its display text apart from the
			// provider's carried the provider's text as `errorClassificationMessage`.
			// The viewer never reads it and a spread copied it unredacted: drop it.
			const { errorClassificationMessage: _legacyErrorText, ...current } = message as AssistantMessage & {
				errorClassificationMessage?: unknown;
			};
			// Drop opaque provider-replay state (encrypted reasoning / native history) the viewer
			// never reads and we cannot redact field-by-field: `providerPayload`, any
			// `redactedThinking` blocks, native Anthropic server-tool blocks
			// (`server_tool_use` input / `web_search_tool_result` encrypted_content),
			// chat-completions `reasoning_details` envelopes, which hold the raw reasoning text,
			// and the encrypted entries tool calls keep from them.
			return {
				...current,
				providerPayload: undefined,
				errorMessage:
					message.errorMessage === undefined
						? undefined
						: o.obfuscate(message.errorMessage, sharedRegexSecretValues),
				errorDisplayMessage:
					message.errorDisplayMessage === undefined
						? undefined
						: o.obfuscate(message.errorDisplayMessage, sharedRegexSecretValues),
				content: dropReasoningDetailsEnvelopes(
					message.content.flatMap((block): AssistantMessage["content"] => {
						if (block.type === "redactedThinking" || block.type === "anthropicServerTool") return [];
						if (block.type === "text") {
							return [{ ...block, text: o.obfuscate(block.text, sharedRegexSecretValues) }];
						}
						if (block.type === "thinking") {
							return [{ ...block, thinking: o.obfuscate(block.thinking, sharedRegexSecretValues) }];
						}
						if (block.type === "toolCall") {
							return [
								{
									...block,
									arguments:
										argumentsContext && hasBlobReference(block.arguments)
											? block.arguments
											: obfuscateToolArguments(o, block.arguments, sharedRegexSecretValues),
									thoughtSignature: dropToolCallReasoningDetail(block.thoughtSignature),
									intent:
										block.intent === undefined
											? undefined
											: o.obfuscate(block.intent, sharedRegexSecretValues),
									rawBlock:
										block.rawBlock === undefined
											? undefined
											: o.obfuscate(block.rawBlock, sharedRegexSecretValues),
								},
							];
						}
						return [block];
					}),
				),
			};
		}
		case "bashExecution":
			return {
				...message,
				command: o.obfuscate(message.command, sharedRegexSecretValues),
				output: o.obfuscate(message.output, sharedRegexSecretValues),
				meta: redactShareOutputMeta(o, message.meta, sharedRegexSecretValues),
			};
		case "pythonExecution":
			return {
				...message,
				code: o.obfuscate(message.code, sharedRegexSecretValues),
				output: o.obfuscate(message.output, sharedRegexSecretValues),
				meta: redactShareOutputMeta(o, message.meta, sharedRegexSecretValues),
			};
		case "branchSummary":
			return { ...message, summary: o.obfuscate(message.summary, sharedRegexSecretValues) };
		case "compactionSummary":
			return {
				...message,
				providerPayload: undefined,
				summary: o.obfuscate(message.summary, sharedRegexSecretValues),
				shortSummary:
					message.shortSummary === undefined
						? undefined
						: o.obfuscate(message.shortSummary, sharedRegexSecretValues),
				blocks:
					message.blocks === undefined
						? undefined
						: (redactShareContent(o, message.blocks, sharedRegexSecretValues) as (TextContent | ImageContent)[]),
			};
		case "fileMention":
			return {
				...message,
				files: message.files.map(file => ({
					...file,
					path: o.obfuscate(file.path, sharedRegexSecretValues),
					content: o.obfuscate(file.content, sharedRegexSecretValues),
				})),
			};
		default:
			return message;
	}
}

/** Share the session; uploads to the share server unless `options.store` is `"gist"`. */
export async function shareSession(sm: SessionManager, options?: ShareSessionOptions): Promise<ShareSessionResult> {
	// The share holds every entry: those before a newest compaction's cut are read too. The options, redaction among
	// them, belong to this session, so another that replaced it during the read is not shared.
	if (sm.isHistoryLoaded?.() === false) {
		const sessionId = sm.getSessionId();
		await sm.loadHistory();
		if (sm.getSessionId() !== sessionId) throw new Error("The session changed before it was shared.");
	}
	const source = buildSessionData(sm, options?.state);
	const obfuscator = options?.obfuscator?.hasSecrets() ? options.obfuscator : undefined;
	omitShareReplayProvenance(source, obfuscator !== undefined);
	const argumentsContext = obfuscator ? await collectShareArguments(sm, source, obfuscator) : undefined;
	const data = obfuscator ? redactSessionDataForShare(obfuscator, source, argumentsContext) : source;
	const prepareEntry: ShareEntryPreparer = async entry => {
		const [resolved] = await sm.resolveReadOnlyImages([entry]);
		if (!obfuscator || !argumentsContext) return resolved!;
		// The same last pass as the snapshot's: an image resolved here, and the arguments redacted
		// with it, are the last text the upload gains.
		return obfuscator.batch(() => {
			const prepared = redactResolvedShareArguments(obfuscator, entry, resolved!, argumentsContext.sharedValues);
			return maskEveryShareString(obfuscator, prepared, argumentsContext.sharedValues, shareKeptWhole(prepared));
		});
	};
	const keyBytes = new Uint8Array(SHARE_KEY_BYTES);
	crypto.getRandomValues(keyBytes);
	const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
	const keyText = Buffer.from(keyBytes).toString("base64url");
	const base = normalizeShareServerUrl(options?.serverUrl);

	if (options?.store === "gist") {
		const forGist = await sealToFit(key, data, GIST_MAX_SEALED_BYTES, prepareEntry);
		const gist = await tryCreateGist(forGist.sealed);
		if (gist) {
			return {
				url: `${base}/${gist.id}#${keyText}`,
				method: "gist",
				gistUrl: gist.url,
				truncated: forGist.truncated,
				sealedBytes: forGist.sealed.byteLength,
			};
		}
		// gh unusable or gist creation failed — fall back to the share server.
		return shareViaServer(key, data, base, keyText, forGist, prepareEntry);
	}

	return shareViaServer(key, data, base, keyText, undefined, prepareEntry);
}

/** Strip trailing slashes so `<base>/<id>` composes cleanly. */
export function normalizeShareServerUrl(serverUrl?: string): string {
	const base = (serverUrl ?? DEFAULT_SHARE_URL).trim().replace(/\/+$/, "");
	return base || DEFAULT_SHARE_URL;
}

interface SealedSession {
	sealed: Uint8Array<ArrayBuffer>;
	truncated: boolean;
}

type ShareTrim = (value: JsonValue) => JsonValue;

/** Seal `data`, trimming content until the sealed blob fits `maxBytes`. Exported for tests. */
export async function sealToFit(
	key: CryptoKey,
	data: SessionData,
	maxBytes: number,
	prepareEntry?: ShareEntryPreparer,
): Promise<SealedSession> {
	const trims: ShareTrim[] = [];
	const attempt = async (snapshot: SessionData): Promise<{ sealed?: Uint8Array<ArrayBuffer>; bytes: number }> => {
		// Entry arrays stay unresolved between attempts; only their surrounding metadata is trimmed here.
		const arrays = new Set<readonly unknown[]>([snapshot.entries]);
		for (const sub of Object.values(snapshot.subSessions ?? {})) arrays.add(sub.entries);
		const preparation: PayloadPreparation = {
			arrays,
			async prepare(value) {
				// Only the registered SessionEntry arrays use this callback.
				const entry = value as SessionEntry;
				let prepared = prepareEntry ? await prepareEntry(entry) : entry;
				for (const trim of trims) prepared = trim(prepared as unknown as JsonValue) as unknown as SessionEntry;
				return prepared;
			},
		};
		const metadata: SessionData = {
			...snapshot,
			entries: [],
			subSessions: snapshot.subSessions
				? Object.fromEntries(Object.entries(snapshot.subSessions).map(([id, sub]) => [id, { ...sub, entries: [] }]))
				: snapshot.subSessions,
		};
		let trimmed = metadata;
		for (const trim of trims) trimmed = trim(trimmed as unknown as JsonValue) as unknown as SessionData;
		trimmed.entries = snapshot.entries;
		for (const [id, sub] of Object.entries(snapshot.subSessions ?? {}))
			trimmed.subSessions![id].entries = sub.entries;
		const compressed = await compressShareData(trimmed, maxBytes, preparation);
		if (!compressed.data) return { bytes: compressed.bytes + IV_LENGTH + 16 };
		const sealed = await sealCompressedSession(key, compressed.data);
		return { sealed, bytes: sealed.byteLength };
	};
	let result = await attempt(data);
	if (result.sealed) return { sealed: result.sealed, truncated: false };

	trims.push(value => runNested(stripContainerImages(value as object, new ContainerPath())) as JsonValue);
	result = await attempt(data);
	if (result.sealed) return { sealed: result.sealed, truncated: true };

	for (const cap of TEXT_CAPS) {
		trims.push(value =>
			mapJsonStrings(value, text => (text.length > cap ? `${text.slice(0, cap)}\n…[truncated for share]` : text)),
		);
		result = await attempt(data);
		if (result.sealed) return { sealed: result.sealed, truncated: true };
	}

	let working = data;
	while (working.entries.length > 4) {
		working = { ...working, entries: working.entries.slice(Math.ceil(working.entries.length / 2)) };
		result = await attempt(working);
		if (result.sealed) return { sealed: result.sealed, truncated: true };
	}
	throw new Error(`Session too large to share: ${result.bytes} bytes sealed exceeds the ${maxBytes} byte limit`);
}

async function compressShareData(
	data: SessionData,
	maxBytes: number,
	preparation: PayloadPreparation,
): Promise<{ data?: Uint8Array<ArrayBuffer>; bytes: number }> {
	const stream = new CompressionStream("gzip");
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	const collected = (async () => {
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes + IV_LENGTH + 16 <= maxBytes) chunks.push(value);
			else chunks.length = 0;
		}
		if (bytes + IV_LENGTH + 16 > maxBytes) return { bytes };
		const compressed = new Uint8Array(bytes);
		let offset = 0;
		for (const chunk of chunks) {
			compressed.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return { data: compressed, bytes };
	})();
	const encoder = new TextEncoder();
	const buffer = new Uint8Array(64 * 1024);
	let length = 0;
	try {
		for await (const piece of jsonTextPieces(data, preparation)) {
			let rest = piece;
			while (rest.length > 0) {
				const { read, written } = encoder.encodeInto(rest, buffer.subarray(length));
				length += written;
				rest = rest.slice(read);
				if (rest.length > 0 || length === buffer.length) {
					await writer.write(buffer.slice(0, length));
					length = 0;
				}
			}
		}
		if (length > 0) await writer.write(buffer.slice(0, length));
		await writer.close();
		return await collected;
	} catch (error) {
		await writer.abort(error).catch(() => undefined);
		await collected.catch(() => undefined);
		throw error;
	} finally {
		writer.releaseLock();
		reader.releaseLock();
	}
}

/** `[12B IV][AES-256-GCM(gzip(json))]` — decrypted and gunzipped by share-loader.js. */
async function sealCompressedSession(
	key: CryptoKey,
	compressed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	const iv = new Uint8Array(IV_LENGTH);
	crypto.getRandomValues(iv);
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, compressed));
	const out = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
	out.set(iv, 0);
	out.set(ciphertext, IV_LENGTH);
	return out;
}

/** Strip only image payloads; `inside` makes a cycle fail instead of walking forever. */
function* stripContainerImages(container: object, inside: ContainerPath): NestedWalk<object> {
	inside.enter(container);
	if (Array.isArray(container)) {
		let out: unknown[] | undefined;
		for (let index = 0; index < container.length; index++) {
			const item: unknown = container[index];
			const next =
				strippedImageBlock(item) ?? (isNonNullObject(item) ? yield stripContainerImages(item, inside) : item);
			if (next === item) continue;
			out ??= container.slice();
			out[index] = next;
		}
		inside.leave(container);
		return out ?? container;
	}
	const holder = container as Record<string, unknown>;
	let out: Record<string, unknown> | undefined;
	for (const key of Object.keys(holder)) {
		const item = holder[key];
		const next = isNonNullObject(item) ? yield stripContainerImages(item, inside) : strippedDataUrl(item);
		if (next === item) continue;
		out ??= { ...holder };
		out[key] = next;
	}
	inside.leave(container);
	return out ?? container;
}

/** The text block that stands in for `item` when it is an image block whose string `data` is over 1024 characters; undefined when not. */
function strippedImageBlock(item: unknown): TextContent | undefined {
	const data = isRecord(item) && item.type === "image" ? item.data : undefined;
	return typeof data === "string" && data.length > 1024 ? { type: "text", text: IMAGE_OMITTED_TEXT } : undefined;
}

/** {@link BLANK_IMAGE_DATA_URL} in place of `item` when it is a `data:` URL over 1024 characters; `item` itself when not. */
function strippedDataUrl(item: unknown): unknown {
	return typeof item === "string" && item.length > 1024 && item.startsWith("data:") ? BLANK_IMAGE_DATA_URL : item;
}

/** Create a secret gist holding base64 of the sealed blob; null when `gh` is unusable. */
async function tryCreateGist(sealed: Uint8Array): Promise<{ id: string; url: string } | null> {
	if (!$which("gh")) return null;
	const auth = await $`gh auth status`.quiet().nothrow();
	if (auth.exitCode !== 0) {
		logger.debug("share: gh present but not authenticated; falling back to share server");
		return null;
	}

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-share-"));
	try {
		const file = path.join(dir, GIST_FILENAME);
		await Bun.write(file, Buffer.from(sealed).toString("base64"));
		const result = await $`gh gist create --public=false ${file}`.quiet().nothrow();
		if (result.exitCode !== 0) {
			logger.warn("share: gist creation failed; falling back to share server", {
				stderr: result.stderr.toString("utf-8").trim().slice(0, 500),
			});
			return null;
		}
		const url = result.text().trim().split("\n").pop()?.trim() ?? "";
		const id = url.split("/").pop() ?? "";
		if (!GIST_ID_RE.test(id)) {
			logger.warn("share: could not parse gist id from gh output", { url });
			return null;
		}
		return { id, url };
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Seal to the server cap (reusing `preFit` when it already fits) and upload. */
async function shareViaServer(
	key: CryptoKey,
	data: SessionData,
	base: string,
	keyText: string,
	preFit?: SealedSession,
	prepareEntry?: ShareEntryPreparer,
): Promise<ShareSessionResult> {
	const forServer =
		preFit && preFit.sealed.byteLength <= SERVER_MAX_SEALED_BYTES
			? preFit
			: await sealToFit(key, data, SERVER_MAX_SEALED_BYTES, prepareEntry);
	const id = await uploadToServer(forServer.sealed, base);
	return {
		url: `${base}/${id}#${keyText}`,
		method: "server",
		truncated: forServer.truncated,
		sealedBytes: forServer.sealed.byteLength,
	};
}

/** POST the sealed blob to the share server; returns the assigned id. */
async function uploadToServer(sealed: Uint8Array, base: string): Promise<string> {
	let res: Response;
	try {
		res = await fetch(base, {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			body: sealed,
		});
	} catch (err) {
		throw new Error(`Share upload to ${base} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!res.ok) {
		const detail = (await res.text().catch(() => "")).trim().slice(0, 200);
		throw new Error(`Share upload to ${base} failed: HTTP ${res.status}${detail ? ` (${detail})` : ""}`);
	}
	const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
	const id = body && typeof body.id === "string" ? body.id : "";
	if (!/^[A-Za-z0-9_-]{10,64}$/.test(id)) {
		throw new Error(`Share upload to ${base} failed: server returned no usable id`);
	}
	return id;
}
