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
import type { AssistantMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { dropToolCallReasoningDetail } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { dropReasoningDetailsEnvelopes } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { $which, isRecord, logger, structuredCloneDeep } from "@oh-my-pi/pi-utils";
import { DEFAULT_SHARE_URL } from "@oh-my-pi/pi-wire";
import { $ } from "bun";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { SecretValueSet } from "../secrets/placeholder";
import { type SessionEntry, type SessionHeader, TITLE_CHANGE_ENTRY_TYPE } from "../session/session-entries";
import { maskSharedEntry, maskStoredData, type TextMask } from "../session/session-entry-mask";
import type { SessionManager } from "../session/session-manager";
import type { OutputMeta } from "../tools/output-meta-format";
import type { SubSession } from "../session/sub-sessions";
import { buildSessionData, type SessionData } from "./html";
import { jsonTextPieces } from "./html/payload";

export { DEFAULT_SHARE_URL };

/** Hard cap for blobs accepted by the share server (mirrors relay shareMaxBytes). */
export const SERVER_MAX_SEALED_BYTES = 1_000_000;
/** Gist raw fetches cap at 10 MB; keep base64 (×4/3) comfortably under it. */
const GIST_MAX_SEALED_BYTES = 5_000_000;

const IV_LENGTH = 12;
/** What AES-GCM adds to the ciphertext. */
const TAG_LENGTH = 16;
/** How long a share works on entries before it gives the event loop a turn. */
const WORK_SLICE_MS = 50;
/** Characters of JSON text handed to the compressor at once. */
const CHUNK_CHARS = 64 * 1024;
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
	 * `redactedThinking`, `compaction.preserveData`), untyped extension payloads
	 * (`details`/`data`/`outputSchema`) and the state that only a resume or a revival
	 * reads ({@link UNSHARED_FIELDS}) are dropped rather than walked. Pass
	 * undefined to skip this redaction; the session's store mask
	 * (`secrets.maskSessionStore`) applies either way.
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

/**
 * The whole document that {@link shareSession} seals entry by entry: redacted when an obfuscator is provided, then masked
 * with the session store's values. The store's mask holds secrets the obfuscator may not (a `_FILE` variable's, or every
 * environment one under `secrets.enabled: auto`), and the live entries hold their values.
 */
export function buildShareSnapshot(sm: SessionManager, options?: ShareSessionOptions): SessionData {
	return maskForShare(sm, buildSessionData(sm, options?.state), options?.obfuscator);
}

/** `data` of `sm` as a share may carry it, its sub-sessions included; see {@link buildShareSnapshot}. */
export function maskForShare(sm: SessionManager, data: SessionData, obfuscator?: SecretObfuscator): SessionData {
	return maskWith(sm.storeMask(), data, obfuscator);
}

/**
 * {@link maskForShare} under a given store mask. For a part of a document, `sharedRegexSecretValues` holds what
 * {@link collectShareRegexSecretValues} finds in all of it.
 */
function maskWith(
	storeMask: TextMask | null,
	data: SessionData,
	obfuscator?: SecretObfuscator,
	sharedRegexSecretValues?: SecretValueSet,
): SessionData {
	const redacted = obfuscator?.hasSecrets()
		? redactSessionDataForShare(obfuscator, data, sharedRegexSecretValues)
		: data;
	return storeMask ? maskEveryShareText(redacted, storeMask) : redacted;
}

/**
 * `data` with `mask` applied to every text, whichever field holds it, so a field that the typed redaction does not
 * name cannot carry a secret out. Kept are the ids, types and roles the viewer links and tells entries by, and image
 * bytes ({@link maskSharedEntry}): less than the session store keeps, whose copy a resume reads.
 */
function maskEveryShareText(data: SessionData, mask: TextMask): SessionData {
	return {
		...data,
		header: maskSharedEntry(data.header, mask),
		systemPrompt: maskStoredData(data.systemPrompt, mask),
		tools: maskStoredData(data.tools, mask),
		entries: data.entries.map(entry => maskSharedEntry(entry, mask)),
		subSessions:
			data.subSessions &&
			Object.fromEntries(
				Object.entries(data.subSessions).map(([key, sub]) => [
					key,
					{
						...sub,
						header: maskSharedEntry(sub.header, mask),
						entries: sub.entries.map(entry => maskSharedEntry(entry, mask)),
					},
				]),
			),
	};
}

/**
 * The fields a redacted share leaves out of an entry of each type: opaque or untyped state, and state that only a
 * resume or a revival reads.
 */
const UNSHARED_FIELDS: { readonly [type in SessionEntry["type"]]?: readonly string[] } = {
	compaction: ["details", "preserveData"],
	branch_summary: ["details"],
	custom_message: ["details"],
	custom: ["data"],
	mode_change: ["data"],
	model_usage: ["completion", "judgment"],
	session_init: [
		"outputSchema",
		"workPoolYieldItems",
		"spawnSpec",
		"heldChangeBase",
		"livePromptBuild",
		"systemPromptSources",
	],
};

/** `entry` without its {@link UNSHARED_FIELDS}, none of them read: a cold entry reads one by parsing its stored record. */
function withoutUnsharedFields(entry: SessionEntry): SessionEntry {
	const unshared = UNSHARED_FIELDS[entry.type];
	if (!unshared?.some(field => Object.hasOwn(entry, field))) return entry;
	const shared: Record<string, unknown> = {};
	for (const key of Object.keys(entry)) {
		if (!unshared.includes(key)) shared[key] = Reflect.get(entry, key);
	}
	return shared as unknown as SessionEntry;
}

/**
 * Redact secrets from a share snapshot. A share blob leaves the machine, so
 * every text-bearing field is rewritten through the obfuscator. The walk is
 * typed end-to-end (no generic object traversal): inline image bytes are left
 * intact (size-trimmed later by {@link stripImagePayloads}) and opaque,
 * untyped payloads we cannot redact field-by-field (`compaction.preserveData`,
 * extension `details`/`data`, `mode_change.data`, structured output schemas)
 * are dropped so they cannot leak.
 */
function collectShareRegexSecretValues(
	o: SecretObfuscator,
	data: SessionData,
	values = new SecretValueSet(),
): SecretValueSet {
	const add = (value: string | undefined): void => {
		if (value === undefined) return;
		for (const secretValue of o.collectRegexSecretValuesForObfuscation(value)) {
			values.add(secretValue);
		}
	};
	const addJsonStrings = (root: unknown): void => {
		const pending = [root];
		while (pending.length > 0) {
			const value = pending.pop();
			if (typeof value === "string") add(value);
			else if (Array.isArray(value)) for (const item of value) pending.push(item);
			else if (isRecord(value)) for (const item of Object.values(value)) pending.push(item);
		}
	};
	const addContent = (content: string | UserContentBlock[]): void => {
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
				addContent(message.content as string | UserContentBlock[]);
				return;
			case "assistant":
				add(message.errorMessage);
				for (const block of message.content) {
					if (block.type === "text") add(block.text);
					else if (block.type === "thinking") add(block.thinking);
					else if (block.type === "toolCall") {
						addJsonStrings(block.arguments);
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
	sharedRegexSecretValues?: SecretValueSet,
): SessionData {
	return o.batch(() =>
		redactSessionDataBatch(o, data, sharedRegexSecretValues ?? collectShareRegexSecretValues(o, data)),
	);
}

function redactSessionDataBatch(
	o: SecretObfuscator,
	data: SessionData,
	sharedRegexSecretValues: SecretValueSet,
): SessionData {
	const redacted: SessionData = {
		...data,
		header: redactShareHeader(o, data.header, sharedRegexSecretValues),
		systemPrompt:
			data.systemPrompt === undefined ? undefined : o.obfuscate(data.systemPrompt, sharedRegexSecretValues),
		tools: data.tools?.map(tool => ({
			...tool,
			description: o.obfuscate(tool.description, sharedRegexSecretValues),
		})),
		entries: data.entries.map(entry => redactShareEntry(o, withoutUnsharedFields(entry), sharedRegexSecretValues)),
		subSessions: data.subSessions
			? Object.fromEntries(
					Object.entries(data.subSessions).map(([key, sub]) => [
						key,
						redactShareSubSession(o, sub, sharedRegexSecretValues),
					]),
				)
			: data.subSessions,
	};
	return maskEveryShareText(redacted, {
		empty: false,
		maskText: text => o.obfuscate(text, sharedRegexSecretValues),
	});
}

function redactShareSubSession(
	o: SecretObfuscator,
	sub: SubSession,
	sharedRegexSecretValues: ReadonlySet<string>,
): SubSession {
	return {
		...sub,
		header: redactShareHeader(o, sub.header, sharedRegexSecretValues),
		entries: sub.entries.map(entry => redactShareEntry(o, withoutUnsharedFields(entry), sharedRegexSecretValues)),
	};
}

function redactShareEntry(
	o: SecretObfuscator,
	entry: SessionEntry,
	sharedRegexSecretValues: ReadonlySet<string>,
): SessionEntry {
	switch (entry.type) {
		case "message":
			return { ...entry, message: redactShareMessage(o, entry.message, sharedRegexSecretValues) };
		case "compaction":
			return {
				...entry,
				summary: o.obfuscate(entry.summary, sharedRegexSecretValues),
				shortSummary:
					entry.shortSummary === undefined ? undefined : o.obfuscate(entry.shortSummary, sharedRegexSecretValues),
				details: undefined,
				preserveData: undefined,
			};
		case "branch_summary":
			return { ...entry, summary: o.obfuscate(entry.summary, sharedRegexSecretValues), details: undefined };
		case "custom_message":
			return {
				...entry,
				content: redactShareContent(o, entry.content, sharedRegexSecretValues) as typeof entry.content,
				details: undefined,
			};
		case "custom":
			return { ...entry, data: undefined };
		case "mode_change":
			return { ...entry, data: undefined };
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

function redactShareContent(
	o: SecretObfuscator,
	content: string | UserContentBlock[],
	sharedRegexSecretValues: ReadonlySet<string>,
): string | UserContentBlock[] {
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
				content: redactShareContent(o, message.content, sharedRegexSecretValues) as UserContentBlock[],
			};
		case "assistant":
			// Drop opaque provider-replay state (encrypted reasoning / native history) the viewer
			// never reads and we cannot redact field-by-field: `providerPayload`, any
			// `redactedThinking` blocks, native Anthropic server-tool blocks
			// (`server_tool_use` input / `web_search_tool_result` encrypted_content),
			// chat-completions `reasoning_details` envelopes, which hold the raw reasoning text,
			// and the encrypted entries tool calls keep from them.
			return {
				...message,
				providerPayload: undefined,
				errorMessage:
					message.errorMessage === undefined
						? undefined
						: o.obfuscate(message.errorMessage, sharedRegexSecretValues),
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
									// With its `arguments` as they are: the last pass masks them, however deep they nest.
									...block,
									thoughtSignature: dropToolCallReasoningDetail(block.thoughtSignature),
									// The model's arguments from before a hook revised them: retry state the viewer never reads.
									originalArguments: undefined,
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
						: (redactShareContent(o, message.blocks, sharedRegexSecretValues) as typeof message.blocks),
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

/** What a share writes for an entry. It is asked again at each attempt to fit the share, so that no result is kept. */
type ShareEntryPreparer = (entry: SessionEntry) => Promise<SessionEntry>;

/** Share the session; uploads to the share server unless `options.store` is `"gist"`. */
export async function shareSession(sm: SessionManager, options?: ShareSessionOptions): Promise<ShareSessionResult> {
	const source = buildSessionData(sm, options?.state);
	const redactor = options?.obfuscator?.hasSecrets() ? options.obfuscator : undefined;
	// Every part is masked as the first one is, whatever the session's settings become while the share is written.
	const storeMask = sm.storeMask();
	const lossesAtStart = redactor?.redactionLosses;
	let sliceStart = performance.now();
	// Resolved before the masks, which have to read the text that a reference stands for.
	const resolvedAlone = async (entry: SessionEntry): Promise<SessionData> => {
		if (performance.now() - sliceStart > WORK_SLICE_MS) {
			await Bun.sleep(0);
			sliceStart = performance.now();
		}
		const entries = await sm.resolveReadOnlyImages([redactor ? withoutUnsharedFields(entry) : entry]);
		return { header: null, entries, leafId: null };
	};
	const frame = { ...source, entries: [] };
	const sharedValues = new SecretValueSet();
	const masked = (part: SessionData): SessionData => {
		const result = maskWith(storeMask, part, redactor, sharedValues);
		if (redactor?.redactionLosses !== lossesAtStart) {
			throw new Error(
				"A secret was removed or secret redaction was switched off while the session was being shared, so nothing was uploaded. Share it again.",
			);
		}
		return result;
	};
	if (redactor) {
		collectShareRegexSecretValues(redactor, frame, sharedValues);
		for (const entry of source.entries) {
			collectShareRegexSecretValues(redactor, await resolvedAlone(entry), sharedValues);
		}
		// An early entry can hold a placeholder whose value only a later one shows, next to text that is secret together
		// with that value. So the redactor meets every value before the first entry is written.
		masked(frame);
		for (const entry of source.entries) masked(await resolvedAlone(entry));
	}
	const data = { ...masked(frame), entries: source.entries };
	const prepareEntry: ShareEntryPreparer = async entry => masked(await resolvedAlone(entry)).entries[0]!;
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
		return shareViaServer(key, data, base, keyText, prepareEntry, forGist);
	}

	return shareViaServer(key, data, base, keyText, prepareEntry);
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

/**
 * Seal `data`, each entry as `prepareEntry` gives it, trimming content until the sealed blob fits `maxBytes`. An
 * attempt writes entry after entry and ends where it passes the limit, so besides `data` it holds one entry and
 * `maxBytes` of what it packed. Exported for tests.
 */
export async function sealToFit(
	key: CryptoKey,
	data: SessionData,
	maxBytes: number,
	prepareEntry: ShareEntryPreparer = async entry => entry,
): Promise<SealedSession> {
	const whole = await sealWithin(key, data, maxBytes, prepareEntry);
	if (whole) return { sealed: whole, truncated: false };

	const sealTrimmed = (entries: SessionEntry[], cap: number) =>
		sealWithin(key, { ...trimmedForShare({ ...data, entries: [] }, cap), entries }, maxBytes, async entry =>
			trimmedForShare(await prepareEntry(entry), cap),
		);
	for (const cap of [Number.POSITIVE_INFINITY, ...TEXT_CAPS]) {
		const sealed = await sealTrimmed(data.entries, cap);
		if (sealed) return { sealed, truncated: true };
	}

	// Last resort: drop oldest entries (orphaned children render as roots).
	let entries = data.entries;
	while (entries.length > 4) {
		entries = entries.slice(Math.ceil(entries.length / 2));
		const sealed = await sealTrimmed(entries, Math.min(...TEXT_CAPS));
		if (sealed) return { sealed, truncated: true };
	}

	throw new Error(
		`Session too large to share: trimmed as far as it goes, it still exceeds the ${maxBytes} byte limit`,
	);
}

/** A copy of `value`, whose parts the live session may hold, without image payloads and with every string cut at `cap`. */
function trimmedForShare<T>(value: T, cap: number): T {
	const copy = structuredCloneDeep(value);
	walkInPlace(copy, stripImagePayloads);
	walkInPlace(copy, (item, pending) => capLongStrings(item, cap, pending));
	return copy;
}

/** `[12B IV][AES-256-GCM(gzip(JSON))]` — decrypted and gunzipped by share-loader.js. Undefined when over `maxBytes`. */
async function sealWithin(
	key: CryptoKey,
	data: SessionData,
	maxBytes: number,
	prepareEntry: ShareEntryPreparer,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const pieces = jsonTextPieces(data, {
		arrays: new Set([data.entries]),
		prepare: entry => prepareEntry(entry as SessionEntry),
	});
	const packed: Uint8Array[] = [];
	let sealedBytes = IV_LENGTH + TAG_LENGTH;
	const text = new Response(utf8Chunks(pieces)).body!;
	for await (const chunk of text.pipeThrough(new CompressionStream("gzip"))) {
		sealedBytes += chunk.byteLength;
		if (sealedBytes > maxBytes) return undefined;
		packed.push(chunk);
	}
	const compressed = Buffer.concat(packed);
	const iv = new Uint8Array(IV_LENGTH);
	crypto.getRandomValues(iv);
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, compressed));
	const out = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
	out.set(iv, 0);
	out.set(ciphertext, IV_LENGTH);
	return out;
}

/** `pieces` as UTF-8, the small ones together: a chunk each would cost more to hand on than to pack. */
async function* utf8Chunks(pieces: AsyncIterable<string>): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	const encoder = new TextEncoder();
	let text = "";
	for await (const piece of pieces) {
		text += piece;
		if (text.length < CHUNK_CHARS) continue;
		yield encoder.encode(text);
		text = "";
	}
	if (text) yield encoder.encode(text);
}

/** Call `step` with `root` and with each value it adds to `pending`, on no call stack: an entry nests past what one holds. */
function walkInPlace(root: unknown, step: (value: unknown, pending: unknown[]) => void): void {
	const pending = [root];
	while (pending.length > 0) step(pending.pop(), pending);
}

/** Replace inline image payloads (image blocks + data: URLs) with tiny placeholders, in place. */
function stripImagePayloads(value: unknown, pending: unknown[]): void {
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item: unknown = value[i];
			if (isRecord(item) && item.type === "image" && typeof item.data === "string" && item.data.length > 1024) {
				value[i] = { type: "text", text: IMAGE_OMITTED_TEXT };
				continue;
			}
			pending.push(item);
		}
		return;
	}
	if (!isRecord(value)) return;
	for (const k in value) {
		const v = value[k];
		if (typeof v === "string") {
			if (v.length > 1024 && v.startsWith("data:")) value[k] = BLANK_IMAGE_DATA_URL;
			continue;
		}
		pending.push(v);
	}
}

/** Truncate every string longer than `cap`, in place. */
function capLongStrings(value: unknown, cap: number, pending: unknown[]): void {
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const item: unknown = value[i];
			if (typeof item === "string" && item.length > cap) value[i] = `${item.slice(0, cap)}\n…[truncated for share]`;
			else pending.push(item);
		}
		return;
	}
	if (!isRecord(value)) return;
	for (const k in value) {
		const v = value[k];
		if (typeof v === "string") {
			if (v.length > cap) value[k] = `${v.slice(0, cap)}\n…[truncated for share]`;
			continue;
		}
		pending.push(v);
	}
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
	prepareEntry: ShareEntryPreparer,
	preFit?: SealedSession,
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
