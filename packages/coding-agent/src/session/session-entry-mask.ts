/**
 * Copy-on-write masking of a session entry or header, of fields of an entry stored apart from it
 * (an `entry_patch` record's patches), and of a `/btw` record, before it reaches the session store
 * (`secrets.maskSessionStore`). Every string is masked except a field that
 * {@link POSITIONS} keeps, and a field is kept only at the position the table names for it: under
 * a tool call's `arguments`, a tool result's `details`, custom data or any other key the table
 * does not name, every string is masked whatever its key or shape, except an image's blob reference (KR14).
 * Object keys, numbers, booleans and `null` are never masked (KR13). An entry made of primitives,
 * plain objects and real arrays with nothing to mask comes back as the same object; a masked one
 * shares every untouched such subtree with the live entry.
 *
 * The walk reads a primitive, a plain object or a real array as itself. Any other node (a `bigint`,
 * a boxed primitive, a node with a callable `toJSON`, a class instance) it reads as the plain data
 * `stringifyJson` itself writes for that node under the same key, and the copy holds that data.
 * A position keeps a value only in the shape the table declares for it, judged on the live value:
 * a string field a primitive string, a `[]` field a real array of strings, an object or
 * array-element position a plain object; any other shape there is free content, every string masked.
 *
 * The `KRn` tags on the table's rows name the keep rules:
 * - KR1: every entry: its `type`, `id`, `parentId`, `timestamp`, `activeLeafId`, `copyOf` and the build that wrote it.
 * - KR2: the session header, which is not an entry: its working directories, the links to other
 *   sessions and the cache keys.
 * - KR3: the fields of each entry `type`; a `service_tier_change` keeps only the tier of each provider family.
 * - KR4: an entry's `message`, by `role`.
 * - KR5: a content block of an entry, of its message or of `compactionSummary.blocks`.
 * - KR6: a block's signature, kept unscanned except an OpenAI Responses reasoning item's summary and content texts.
 * - KR7: image, audio or video data outside a content array, each keeping what KR5's block of its kind keeps.
 *   At KR4, KR5, KR7-KR9 and KR11 alike, a media's bytes are kept as far as they are base64, and what follows is
 *   masked. Its `image_url` or `audio_url` keeps only a blob reference or a data URL's payload, since any other
 *   address can carry a token, and its type only what comes before the parameters, which can hold a file's
 *   name. An image's own `url` is a second address of its `data`: beside that data it is left out when it holds
 *   a value, and an address that is all there is of a media (that `url` without data, a provider file's `uri`,
 *   a Gemini `fileUri`) is kept.
 * - KR8: a provider replay carrier: its protocol keys and ciphertext, each at its own place in it; an
 *   `anthropicCompaction` tool change keeps its `type`, its `tool`'s `type` and `name` and its whole
 *   `opaque` object, and a server tool's result content keeps fields by element type only.
 * - KR9: the snapcompact slot of a compaction: its frames.
 * - KR10: the drop rules, each read on the text this walk replaced, never on a non-plain node the
 *   copy holds as its plain stored form: a signed block whose text a value changed loses its
 *   signature; such a carrier, server-tool group or snapcompact slot is left out of the stored copy.
 * - KR11: the `/btw` history record.
 * - KR12: outside this walk, `SessionStoreMask.maskText` never cuts one of its own markers: a held value that
 *   overlaps one replaces it whole, and a marker no held value overlaps stays as it is.
 * - KR13: object keys, numbers, booleans and `null`, never masked.
 * - KR14: in free content, an image's or audio's blob reference (`blob:sha256:` and a 64-hex content
 *   hash) where persistence externalizes it and a load resolves it, by the rule both use
 *   ({@link resolvedImageSiteOf}). In every entry, the `data` of a `content` image or audio block, of
 *   an image under `preview`, of an `audio` block under `audio`, or of an `images` or `audios`
 *   element. In a cold entry's record ({@link MaskedForm} `record`) also the `result` of a generated
 *   image (`image_generation_call`) and an `image_url` or `audio_url`, a
 *   string in a list under it too, and an array nested in an array sits under the outer array's key:
 *   the record holds the reference there where the live entry holds the data a load resolved, so the
 *   store gets the same bytes cold or whole. A snapcompact frame's `data`, which a load leaves as a
 *   reference, any other blob reference in free content, and image or audio data that is no blob
 *   reference, are masked.
 *
 * A share ({@link maskSharedEntry}) leaves the machine and is never resumed, so its walk keeps less at the same
 * positions: the fields a row lists under `shared`, by which the share's viewer finds and tells entries, messages,
 * blocks and results apart, and the base64 of a media (KR7) or its blob reference. A path, an address, a media's type,
 * a signature, ciphertext and an `opaque` object are masked there like any other text.
 */
import { isBoxedPrimitive } from "node:util/types";
import { SERVICE_TIER_FAMILIES } from "@oh-my-pi/pi-ai";
import {
	ContainerPath,
	countNewlines,
	isRecord,
	type NestedWalk,
	runNested,
	stringifyDeepJson,
	tryParseJson,
} from "@oh-my-pi/pi-utils";
import type { SessionStoreMask } from "../secrets/session-store-mask";
import { BLOB_HASH_RE, BLOB_PREFIX, isBlobRef } from "./blob-store";
import { type ImageSite, imageAt, resolvedImageSiteOf } from "./session-persistence";
import type { SessionTitleUpdate } from "./session-title-slot";

/** A child the parent copy leaves out: an object key omitted, an array item removed. */
const DROP: unique symbol = Symbol("drop");

/** A place in the session format where the table keeps fields. */
type PositionName =
	| "entry"
	| "header"
	| "runtime"
	| "modelFallback"
	| "judgment"
	| "serviceTier"
	| "retryFallback"
	| "preserveData"
	| "message"
	| "stopDetails"
	| "retryRecovery"
	| "supersededBy"
	| "inputTransformation"
	| "requestControls"
	| "requestCapture"
	| "requestControlTools"
	| "requestControlEffort"
	| "responsesEffortControls"
	| "responsesEffortAnchor"
	| "toolResultMetadata"
	| "screenshot"
	| "videoReadOutput"
	| "videoReadFrame"
	| "videoReadAudio"
	| "safetyCheck"
	| "outputMeta"
	| "truncation"
	| "outputSource"
	| "limits"
	| "columnTruncated"
	| "minimized"
	| "fileMentionFile"
	| "block"
	| "toolCallMetadata"
	| "computerAction"
	| "fallbackModel"
	| "image"
	| "audio"
	| "video"
	| "audioFormat"
	| "providerFile"
	| "providerPayload"
	| "responsesItem"
	| "responsesPart"
	| "responsesTyped"
	| "computerOutput"
	| "mcpItem"
	| "mcpListTools"
	| "mcpTool"
	| "messageToolChange"
	| "anthropicCompaction"
	| "compactionToolChange"
	| "compactionTool"
	| "geminiContent"
	| "geminiPart"
	| "geminiFunction"
	| "geminiInlineData"
	| "geminiFileData"
	| "geminiExecutableCode"
	| "geminiCodeResult"
	| "openaiRemoteCompaction"
	| "serverToolBlock"
	| "cacheControl"
	| "webSearchResult"
	| "webSearchError"
	| "toolSearchContent"
	| "toolReference"
	| "snapcompact"
	| "snapcompactFrame"
	| "snapcompactView"
	| "btwRecord"
	| "btwTurn"
	| "systemPromptSource"
	| "btwImage";

/**
 * What the masker keeps in a plain object at one position, each field by the shape it declares.
 * A field's value in any other shape is free content.
 */
interface Position {
	/** Fields kept as written when their value is a primitive string. */
	readonly strings?: readonly string[];
	/** Those of `strings` that a share keeps too: what its viewer finds an entry, a block or a result by. */
	readonly shared?: readonly string[];
	/** Fields holding a media's type, kept but for its parameters ({@link maskMediaType}). */
	readonly mediaTypes?: readonly string[];
	/** Fields holding a media's bytes in base64, or the blob reference in their place ({@link maskMediaData}). */
	readonly mediaData?: readonly string[];
	/** Fields holding a media's address, kept where it names or holds the media itself ({@link maskMediaUrl}). */
	readonly mediaUrls?: readonly string[];
	/** Fields holding another address of the `data` beside them, left out when it holds a value; kept where there is no `data`. */
	readonly mirrors?: readonly string[];
	/** Fields whose value, when a real array, has each primitive-string element kept as written. */
	readonly stringArrays?: readonly string[];
	/** Fields whose value, when a plain object, is kept whole and unscanned. */
	readonly wholeObjects?: readonly string[];
	/** Fields whose value, when a plain object, sits at the named position. */
	readonly objects?: Readonly<Record<string, PositionName>>;
	/** Fields whose value, when a real array, has each plain-object element at the named position. */
	readonly elements?: Readonly<Record<string, PositionName>>;
	/** More rules for an object here, chosen by the string under `key`: a row of its own, or a named position's. */
	readonly variants?: {
		readonly key: "type" | "role";
		readonly by: Readonly<Record<string, Position | PositionName>>;
	};
	/** Read where a child is placed: dropped from the stored copy whole when masking changes any string in it (KR8, KR9, KR10). */
	readonly carrier?: true;
	/** Read on a variant: the signature binding a block to its exact bytes, dropped when masking changes any other string of it (KR6, KR10). */
	readonly signature?: string;
	/** Read on a variant: the signature may be an OpenAI Responses reasoning item, whose summary and content texts are scanned (KR6). */
	readonly reasoning?: true;
	/** Read on a variant: when masking changes it, it and each sibling with the same `type` are dropped from the stored copy (KR10). */
	readonly pair?: true;
}

/** The fields of a position that list names. */
type ListedField =
	| "strings"
	| "shared"
	| "mediaTypes"
	| "mediaData"
	| "mediaUrls"
	| "mirrors"
	| "stringArrays"
	| "wholeObjects";

/**
 * The keep rules, one row per position. A field is kept as written only where its row names it,
 * and only in the shape the row declares; anywhere else the same name holds free data and is masked.
 */
const POSITIONS: Readonly<Record<PositionName, Position>> = {
	/** Presentation ranges: keep the source-kind discriminator, mask labels, ids and paths. */
	systemPromptSource: { strings: ["kind"] },
	/** KR1: every entry; KR3 adds the fields of each entry `type`. */
	entry: {
		strings: ["type", "id", "parentId", "timestamp", "activeLeafId", "copyOf"],
		shared: ["type", "id", "parentId", "timestamp"],
		objects: { runtime: "runtime" },
		variants: {
			key: "type",
			by: {
				/** KR3. `errorMessage` is masked. */
				model_usage: {
					strings: ["purpose", "role", "api", "provider", "model", "stopReason"],
					objects: { judgment: "judgment" },
				},
				/** KR3. */
				thinking_level_change: { strings: ["thinkingLevel", "configured"] },
				/** KR3. */
				model_change: { strings: ["model", "role"], objects: { fallback: "modelFallback" } },
				/** KR3: a tier per provider family; a scalar `serviceTier` is masked. */
				service_tier_change: { objects: { serviceTier: "serviceTier" } },
				/** KR3. `summary`, `shortSummary`, `warning` and `details` are masked. */
				compaction: {
					strings: ["firstKeptEntryId", "method", "providerReplayThroughEntryId"],
					objects: { preserveData: "preserveData" },
				},
				/** KR3. `summary` and `details` are masked. */
				branch_summary: { strings: ["fromId"] },
				/** KR3. `data` is masked. */
				custom: { strings: ["customType"], shared: ["customType"] },
				/** KR3, KR5: its `content` blocks. `details` is masked. */
				custom_message: {
					strings: ["customType", "attribution", "tag"],
					shared: ["customType"],
					elements: { content: "block" },
				},
				/** KR3. `label` is masked. */
				label: { strings: ["targetId"], shared: ["targetId"] },
				/** KR3. `title`, `previousTitle` and `trigger` are masked. */
				title_change: { strings: ["source"] },
				/** KR3. */
				ttsr_injection: { stringArrays: ["injectedRules"] },
				/** KR3. */
				credential_pin: { strings: ["provider", "hash"] },
				/** KR3. `systemPrompt`, `task`, `outputSchema`, `workPoolYieldItems` and `livePromptBuild` (its blocks, as free content) are masked. */
				session_init: {
					strings: [
						"agent",
						"modelRole",
						"resolvedModel",
						"perCallModelIdentity",
						"perCallThinkingLevel",
						"outputSchemaMode",
						"spawns",
						"advisor",
						"parentToolCallId",
					],
					stringArrays: ["tools", "mountedTools", "skills", "hiddenSkills"],
					objects: { retryFallback: "retryFallback" },
					elements: { systemPromptSources: "systemPromptSource" },
				},
				/** KR3. `data` is masked. */
				mode_change: { strings: ["mode"] },
				/** KR4: the entry's message. */
				message: { objects: { message: "message" } },
			},
		},
	},
	/** KR2: the session header (`type: "session"`). Its `title` is masked. */
	header: {
		strings: [
			"type",
			"id",
			"timestamp",
			"titleSource",
			"cwd",
			"parentSession",
			"continuationOf",
			"origin",
			"forkTrigger",
			"forkedAt",
			"branchOf",
			"inheritedThroughEntryId",
			"providerPromptCacheKey",
			"taskPromptCacheKey",
			"requestCaptureStop",
			"requestCaptureDestination",
		],
		shared: ["type", "id", "timestamp"],
		stringArrays: ["additionalDirectories", "previousSessionFiles"],
	},
	/** KR1: the build that wrote an entry. `label` is masked. */
	runtime: { strings: ["version", "commit", "branch", "diff"] },
	/** KR3: `service_tier_change.serviceTier`, each `ServiceTierFamily`'s tier. */
	serviceTier: { strings: SERVICE_TIER_FAMILIES },
	/** KR3: a fallback's model identity and classification; its reason is free text. */
	modelFallback: { strings: ["from", "trigger"] },
	/** KR3: the content-addressed judgment cache link; answer strings remain free text. */
	judgment: { strings: ["state"] },
	/** KR3: `session_init.retryFallback`. */
	retryFallback: { strings: ["primary"], stringArrays: ["chain"] },
	/** KR8, KR9: the slots of `compaction.preserveData` that replay provider state; any other slot is masked. */
	preserveData: {
		objects: {
			openaiRemoteCompaction: "openaiRemoteCompaction",
			anthropicCompaction: "anthropicCompaction",
			snapcompact: "snapcompact",
		},
	},
	/** KR4: an entry's message, by `role`; KR5 its `content` blocks; KR8 its `providerPayload`. */
	message: {
		strings: ["role", "timestamp"],
		shared: ["role", "timestamp"],
		objects: { providerPayload: "providerPayload" },
		elements: { content: "block" },
		variants: {
			key: "role",
			by: {
				/** KR4. `parentIrc` is masked. */
				user: { strings: ["attribution", "tag"] },
				/** KR4. */
				developer: { strings: ["attribution"] },
				/** KR4. `errorMessage`, `errorDisplayMessage`, `toolCallAbortMessages` and the like are masked. */
				assistant: {
					strings: [
						"api",
						"provider",
						"model",
						"responseId",
						"requestId",
						"upstreamProvider",
						"upstreamModel",
						"serviceTier",
						"stopReason",
					],
					stringArrays: ["disabledFeatures"],
					objects: {
						stopDetails: "stopDetails",
						retryRecovery: "retryRecovery",
						requestControls: "requestControls",
						requestCapture: "requestCapture",
						responsesEffortControls: "responsesEffortControls",
					},
					elements: { inputTransformations: "inputTransformation" },
				},
				/** KR4, KR7. `details` is masked. */
				toolResult: {
					strings: ["toolCallId", "toolName", "attribution"],
					shared: ["toolCallId"],
					objects: { providerMetadata: "toolResultMetadata" },
				},
				/** KR4. `details` is masked. */
				custom: { strings: ["customType", "attribution", "tag"], shared: ["customType"] },
				/** KR4. `details` is masked. */
				hookMessage: { strings: ["customType", "attribution", "tag"], shared: ["customType"] },
				/** KR4. `summary` is masked. */
				branchSummary: { strings: ["fromId"] },
				/** KR4, KR5: its `blocks`; KR7: its `images`. `summary`, `shortSummary` and `warning` are masked. */
				compactionSummary: { strings: ["method"], elements: { blocks: "block", images: "image" } },
				/** KR4, KR7. `command` and `output` are masked. */
				bashExecution: { objects: { meta: "outputMeta" }, elements: { images: "image" } },
				/** KR4. `code` and `output` are masked. */
				pythonExecution: { objects: { meta: "outputMeta" } },
				/** KR4. */
				fileMention: { elements: { files: "fileMentionFile" } },
			},
		},
	},
	/** KR4: an assistant message's `stopDetails`. `explanation` is masked. */
	stopDetails: { strings: ["type", "category"] },
	/** KR4: an assistant message's `retryRecovery`. `note` is masked. */
	retryRecovery: {
		strings: ["kind", "status", "recovery", "recoveredAt"],
		objects: { supersededBy: "supersededBy" },
	},
	/** KR4. */
	supersededBy: { strings: ["responseId", "provider", "model"] },
	/** KR4: an element of an assistant message's `inputTransformations[]`; its other keys are masked. */
	inputTransformation: { strings: ["type", "path", "reason"] },
	/** KR4: an assistant message's `requestControls`. */
	requestControls: { objects: { tools: "requestControlTools", effort: "requestControlEffort" } },
	requestCapture: { strings: ["status", "turnId", "manifest", "reason"] },
	/** KR4. */
	requestControlTools: { stringArrays: ["declared", "deferred", "active"] },
	/** KR4. */
	requestControlEffort: { strings: ["topLevel", "tail"] },
	/** KR4: an assistant message's `responsesEffortControls`. */
	responsesEffortControls: {
		strings: ["baseEffort", "currentEffort"],
		objects: { baseAnchor: "responsesEffortAnchor" },
		elements: { transitions: "responsesEffortAnchor" },
	},
	/** KR4: its `baseAnchor` and each of its `transitions`. */
	responsesEffortAnchor: { strings: ["anchor", "effort"] },
	/** KR4: a tool result's `providerMetadata`. */
	toolResultMetadata: {
		strings: ["type"],
		objects: { screenshot: "screenshot", output: "videoReadOutput" },
		elements: { acknowledgedSafetyChecks: "safetyCheck" },
	},
	/** KR4; KR7: its `image_url`. */
	screenshot: { strings: ["type", "file_id"], mediaUrls: ["image_url"] },
	/** KR4, KR8: a `video_read` result's object `output`. */
	videoReadOutput: { objects: { audio: "videoReadAudio" }, elements: { frames: "videoReadFrame" } },
	/** KR7. */
	videoReadFrame: { mediaUrls: ["image_url"] },
	/** KR7. */
	videoReadAudio: { mediaUrls: ["audio_url"] },
	/** KR4, KR5, KR8: an element of a computer-use safety check list. `message` is masked. */
	safetyCheck: { strings: ["id", "code"] },
	/** KR4: a `bashExecution` or `pythonExecution` message's `meta`. `diagnostics` is masked. */
	outputMeta: {
		strings: ["artifactError"],
		objects: { truncation: "truncation", source: "outputSource", limits: "limits", minimized: "minimized" },
	},
	/** KR4. */
	truncation: { strings: ["direction", "truncatedBy", "artifactId"] },
	/** KR4. `value` is masked. */
	outputSource: { strings: ["type"] },
	/** KR4. */
	limits: { objects: { columnTruncated: "columnTruncated" } },
	/** KR4. */
	columnTruncated: { strings: ["unit", "artifactId", "selectorBase"] },
	/** KR4. `filter` is masked. */
	minimized: { strings: ["artifactId"] },
	/** KR4: an element of a `fileMention` message's `files[]`; KR7: its `image`, `audio` and `video`. `path` and `content` are masked. */
	fileMentionFile: { strings: ["skippedReason"], objects: { image: "image", audio: "audio", video: "video" } },
	/** KR5: an element of a `content[]` of an entry or its message, or of `compactionSummary.blocks[]`. */
	block: {
		strings: ["type"],
		shared: ["type"],
		variants: {
			key: "type",
			by: {
				/** KR5, KR6. `thinking` is masked. */
				thinking: {
					strings: ["itemId", "thinkingSignature"],
					signature: "thinkingSignature",
					reasoning: true,
				},
				/** KR6. `text` is masked. */
				text: { strings: ["textSignature"], signature: "textSignature" },
				/** KR5, KR6. `intent` and `rawBlock` are masked; `arguments` is free data. */
				toolCall: {
					strings: ["id", "name", "customWireName", "namespace", "thoughtSignature"],
					shared: ["id"],
					objects: { providerMetadata: "toolCallMetadata" },
					signature: "thoughtSignature",
				},
				/** KR5. */
				redactedThinking: { strings: ["data"] },
				/** KR5. */
				fallback: { objects: { from: "fallbackModel", to: "fallbackModel" } },
				/** KR5. */
				image: "image",
				/** KR5. */
				audio: "audio",
				/** KR5. */
				video: "video",
				/** KR5, KR8, KR10: its `block` is a carrier, and a changed one goes with its server-tool siblings. */
				anthropicServerTool: { objects: { block: "serverToolBlock" }, pair: true },
			},
		},
	},
	/** KR5: a tool call's `providerMetadata`. */
	toolCallMetadata: {
		strings: ["type", "providerItemId"],
		elements: { actions: "computerAction", pendingSafetyChecks: "safetyCheck" },
	},
	/** KR5, KR8: a computer-use action. `text` is masked. */
	computerAction: { strings: ["type", "button"], stringArrays: ["keys"] },
	/** KR5: a `fallback` block's `from` and `to`. */
	fallbackModel: { strings: ["model"] },
	/** KR5: an `image` block; KR7: an image outside a content array. */
	image: {
		strings: ["type", "detail"],
		shared: ["type"],
		mirrors: ["url"],
		mediaTypes: ["mimeType"],
		mediaData: ["data"],
		objects: { providerFile: "providerFile" },
	},
	/** KR5: an `audio` block; KR7: audio outside a content array. `sourcePath` is masked. */
	audio: {
		strings: ["type"],
		shared: ["type"],
		mediaTypes: ["mimeType"],
		mediaData: ["data"],
		objects: { format: "audioFormat" },
	},
	/** KR5: a `video` block; KR7: a mentioned file's video. `videoId`, `sourcePath` and `metadata` are masked. */
	video: { strings: ["type"], shared: ["type"], mediaTypes: ["mimeType"], objects: { preview: "image" } },
	/** KR5, KR7, KR8: the media type of an `audio` block or of an `input_audio` part. */
	audioFormat: { mediaTypes: ["type"] },
	/** KR5, KR7. */
	providerFile: { strings: ["provider", "id", "uri"] },
	/** KR8: a message's or `compactionSummary`'s `providerPayload`, by `type`. */
	providerPayload: {
		carrier: true,
		strings: ["type"],
		variants: {
			key: "type",
			by: {
				/** KR8. */
				openaiResponsesHistory: { strings: ["provider"], elements: { items: "responsesItem" } },
				/** KR8. */
				anthropicMessage: { strings: ["clearAt", "effort"], elements: { toolChanges: "messageToolChange" } },
				/** KR8. */
				anthropicCompaction: "anthropicCompaction",
				/** KR8. `records` is masked. */
				cursorHistory: { strings: ["wireRoute", "digest"] },
				/** KR8. */
				geminiNativeContent: { strings: ["digest"], objects: { content: "geminiContent" } },
			},
		},
	},
	/**
	 * KR8: an OpenAI Responses item of a carrier: an element of `items[]` or `replacementHistory[]`, or
	 * the `compactionItem`. `arguments`, `input`, text and the other fields of `action`, `output` and
	 * `operation` are masked, and so is all of an object `content` or `summary`.
	 */
	responsesItem: {
		strings: ["type", "id", "call_id", "status", "role", "phase", "name", "namespace", "encrypted_content"],
		stringArrays: ["encrypted_function_args"],
		objects: { action: "responsesTyped", output: "responsesTyped", operation: "responsesTyped" },
		elements: {
			content: "responsesPart",
			summary: "responsesPart",
			output: "responsesPart",
			pending_safety_checks: "safetyCheck",
			acknowledged_safety_checks: "safetyCheck",
		},
		variants: {
			key: "type",
			by: {
				/** KR8. */
				image_generation_call: { mediaData: ["result"] },
				/** KR8: the fields KR5 keeps on the block copy of the same call. */
				computer_call: { objects: { action: "computerAction" }, elements: { actions: "computerAction" } },
				/** KR8. */
				computer_call_output: { objects: { output: "computerOutput" } },
				/** KR8. */
				video_read_call_output: { objects: { output: "videoReadOutput" } },
				/** KR8. */
				mcp_list_tools: "mcpListTools",
				/** KR8. */
				mcp_call: "mcpItem",
				/** KR8. */
				mcp_approval_request: "mcpItem",
				/** KR8. */
				mcp_approval_response: "mcpItem",
			},
		},
	},
	/** KR8: an element of a Responses item's `content[]`, `summary[]` or `output[]`. `text` is masked. */
	responsesPart: {
		strings: ["type"],
		variants: {
			key: "type",
			by: {
				/** KR8. */
				input_image: { strings: ["detail", "file_id"], mediaUrls: ["image_url"] },
				/** KR8. */
				input_audio: { strings: ["file_id"], mediaUrls: ["audio_url"], objects: { format: "audioFormat" } },
			},
		},
	},
	/** KR8: a Responses item's `action`, `operation` or object `output`. */
	responsesTyped: { strings: ["type"] },
	/** KR8: a `computer_call_output` item's object `output`. */
	computerOutput: { strings: ["type", "file_id"], mediaUrls: ["image_url"] },
	/** KR8: an `mcp_call`, `mcp_approval_request` or `mcp_approval_response` item. `arguments`, `output`, `error` and `reason` are masked. */
	mcpItem: { strings: ["server_label", "approval_request_id"] },
	/** KR8: an `mcp_list_tools` item. `error` is masked. */
	mcpListTools: { strings: ["server_label", "approval_request_id"], elements: { tools: "mcpTool" } },
	/** KR8: an element of an `mcp_list_tools` item's `tools[]`. `description` and `input_schema` are masked. */
	mcpTool: { strings: ["name"] },
	/** KR8: an element of an `anthropicMessage` payload's `toolChanges[]`. */
	messageToolChange: { strings: ["type", "name"] },
	/**
	 * KR8: `compaction.preserveData.anthropicCompaction`, and an `anthropicCompaction` payload.
	 * `content`, `filesText` and `retainedFiles` are masked.
	 */
	anthropicCompaction: {
		carrier: true,
		strings: ["type", "provider", "model", "signature", "encryptedContent"],
		elements: { toolChanges: "compactionToolChange" },
	},
	/**
	 * KR8: an element of an `anthropicCompaction`'s `toolChanges[]`, the API's raw `tool_changes`,
	 * which its signature covers: `opaque` is kept whole, unscanned. Its own `name` is masked.
	 */
	compactionToolChange: { strings: ["type"], objects: { tool: "compactionTool" }, wholeObjects: ["opaque"] },
	/** KR8: an `anthropicCompaction` tool change's `tool`. */
	compactionTool: { strings: ["type", "name"] },
	/** KR8: a `geminiNativeContent` payload's `content`. */
	geminiContent: { strings: ["role"], elements: { parts: "geminiPart" } },
	/** KR8: an element of a `geminiNativeContent` payload's `content.parts[]`, a Gemini `Part`. `text` is masked. */
	geminiPart: {
		strings: ["thoughtSignature"],
		objects: {
			functionCall: "geminiFunction",
			functionResponse: "geminiFunction",
			inlineData: "geminiInlineData",
			fileData: "geminiFileData",
			executableCode: "geminiExecutableCode",
			codeExecutionResult: "geminiCodeResult",
		},
	},
	/** KR8: a Gemini part's `functionCall` or `functionResponse`. `args` and `response` are masked. */
	geminiFunction: { strings: ["id", "name"] },
	/** KR8. */
	geminiInlineData: { mediaTypes: ["mimeType"], mediaData: ["data"] },
	/** KR8. */
	geminiFileData: { strings: ["fileUri"], mediaTypes: ["mimeType"] },
	/** KR8. `code` is masked. */
	geminiExecutableCode: { strings: ["language"] },
	/** KR8. `output` is masked. */
	geminiCodeResult: { strings: ["outcome"] },
	/** KR8: `compaction.preserveData.openaiRemoteCompaction`, classic or `version: "v2"`. */
	openaiRemoteCompaction: {
		carrier: true,
		strings: ["type", "provider", "version"],
		objects: { compactionItem: "responsesItem" },
		elements: { replacementHistory: "responsesItem" },
	},
	/** KR8: an `anthropicServerTool` block's `block`, by its `type` for its `content`. `input` is masked. */
	serverToolBlock: {
		carrier: true,
		strings: ["type", "id", "name", "tool_use_id"],
		objects: { cache_control: "cacheControl" },
		variants: {
			key: "type",
			by: {
				/** KR8: its results, or its error object. */
				web_search_tool_result: {
					objects: { content: "webSearchError" },
					elements: { content: "webSearchResult" },
				},
				/** KR8: its search result or error object. */
				tool_search_tool_result: { objects: { content: "toolSearchContent" } },
			},
		},
	},
	/** KR8: an `anthropicServerTool` block's `block.cache_control`. */
	cacheControl: { strings: ["type", "ttl", "scope"] },
	/** KR8: an element of a `web_search_tool_result`'s `content[]`: only a `web_search_result` keeps fields. `url`, `title` and `page_age` are masked. */
	webSearchResult: {
		variants: { key: "type", by: { web_search_result: { strings: ["type", "encrypted_content"] } } },
	},
	/** KR8: a `web_search_tool_result`'s object `content`: only a `web_search_tool_result_error` keeps fields. */
	webSearchError: {
		variants: { key: "type", by: { web_search_tool_result_error: { strings: ["type", "error_code"] } } },
	},
	/** KR8: a `tool_search_tool_result`'s object `content`: only its search result and its error keep fields. */
	toolSearchContent: {
		variants: {
			key: "type",
			by: {
				/** KR8. */
				tool_search_tool_search_result: { strings: ["type"], elements: { tool_references: "toolReference" } },
				/** KR8. */
				tool_search_tool_result_error: { strings: ["type", "error_code"] },
			},
		},
	},
	/** KR8: an element of a tool search result's `tool_references[]`: only a `tool_reference` keeps fields. */
	toolReference: { variants: { key: "type", by: { tool_reference: { strings: ["type", "tool_name"] } } } },
	/**
	 * KR9: `compaction.preserveData.snapcompact`, and the archive of its `withoutThinking`. `text`,
	 * `textHead`, `textTail` and `withoutThinking.summary` are masked.
	 */
	snapcompact: {
		carrier: true,
		objects: { withoutThinking: "snapcompactView" },
		elements: { frames: "snapcompactFrame" },
	},
	/** KR9: an element of a snapcompact archive's `frames[]`. */
	snapcompactFrame: { strings: ["detail", "font", "variant"], mediaTypes: ["mimeType"], mediaData: ["data"] },
	/** KR9. */
	snapcompactView: { objects: { archive: "snapcompact" } },
	/** KR11: a `/btw` record. `question`, `answer` and `error` are masked. */
	btwRecord: { strings: ["id", "leafId", "status"], elements: { images: "btwImage", followUps: "btwTurn" } },
	/** KR11: an element of a `/btw` record's `followUps[]`. `question`, `answer` and `error` are masked. */
	btwTurn: { strings: ["status"], elements: { images: "btwImage" } },
	/** KR7, KR11: an element of a `/btw` record's or follow-up's `images[]`. */
	btwImage: { strings: ["type"], mediaTypes: ["mimeType"], mediaData: ["data"] },
};

/**
 * The form of the entry a masking walk reads. `live`: an entry as the session holds it, whose
 * images a load resolved to their data. `record`: a cold entry's record read back for a write
 * (`coldEntryForPersistence`), whose images are the blob references persistence wrote (KR14).
 */
export type MaskedForm = "live" | "record";

/** What a walk asks of a mask: the session store's, or a share's obfuscator. */
export type TextMask = Pick<SessionStoreMask, "empty" | "maskText">;

/**
 * One masking walk: its mask, the form of what it reads, and how many strings it replaced a held
 * value in. The drop rules (KR6, KR8-KR10) read that count over a subtree, so a block or carrier
 * loses its signature or its place only when masking changed text in it, never because the copy
 * holds a non-plain node of it (a `Date`, a `URL`, a `bigint`) as the plain form the session line stores.
 * The walk keeps its own stack ({@link runNested}), so it masks a value as deep as `JSON.parse`
 * reads; `path` makes a cycle fail instead of walking on.
 */
class MaskWalk {
	replacements = 0;
	readonly form: MaskedForm;
	readonly path = new ContainerPath();
	/** Whether the copy goes into a share, which keeps the `shared` fields of a position and not its other ones. */
	readonly shared: boolean;
	readonly #mask: TextMask;

	constructor(mask: TextMask, form: MaskedForm, shared = false) {
		this.#mask = mask;
		this.form = form;
		this.shared = shared;
	}

	/** `text` with every held value replaced by its marker, counted. */
	text(text: string): string {
		const masked = this.#mask.maskText(text);
		if (masked !== text) this.replacements++;
		return masked;
	}

	/** Whether masking would change `text`, without counting it. */
	holdsValue(text: string): boolean {
		return this.#mask.maskText(text) !== text;
	}
}

/**
 * `entry`, in `form`, with every held secret replaced by its marker, for the
 * stored copy only: the live entry is never mutated. Returns `entry` itself
 * when it is plain data with nothing to mask, or when `mask` is `null` or
 * empty. Signed blocks whose text changed lose their signature; provider
 * replay state whose text changed is dropped whole.
 */
export function maskSessionEntry<T>(entry: T, mask: TextMask | null, form: MaskedForm = "live"): T {
	return mask === null || mask.empty ? entry : maskEntry(entry, new MaskWalk(mask, form));
}

/** `entry`, an entry or a session header, with every held secret replaced as a share may carry it, for that copy only. */
export function maskSharedEntry<T>(entry: T, mask: TextMask): T {
	return mask.empty ? entry : maskEntry(entry, new MaskWalk(mask, "live", true));
}

function maskEntry<T>(entry: T, walk: MaskWalk): T {
	if (!isPlainObject(entry)) return maskFreeValue(entry, "", walk) as T;
	const stored = runNested(maskObject(entry, walk, entry.type === "session" ? POSITIONS.header : POSITIONS.entry));
	if (
		entry.type === "session_init" &&
		entry.systemPromptSources !== undefined &&
		stored.systemPrompt !== entry.systemPrompt
	) {
		// The old UTF-16 offsets do not describe blocks whose text masking changed.
		stored.systemPromptSources = undefined;
	}
	return stored as T;
}

/** `record`, a `/btw` history record, with every held secret replaced by its marker, for the stored copy only. */
export function maskBtwRecord<T>(record: T, mask: SessionStoreMask | null): T {
	if (mask === null || mask.empty) return record;
	const walk = new MaskWalk(mask, "live");
	return (
		isPlainObject(record) ? runNested(maskObject(record, walk, POSITIONS.btwRecord)) : maskFreeValue(record, "", walk)
	) as T;
}

/**
 * `fields`, top-level fields of an entry of `type` stored apart from it, such as a patch of an
 * `entry_patch` record, masked as the same values are in that entry's own stored line
 * ({@link maskSessionEntry}) read in `form`: the rules of an entry and of its `type` keep, mask
 * and drop them. Returns `fields` itself when it holds nothing to mask, or when `mask` is `null`
 * or empty.
 */
export function maskEntryFields<T>(fields: T, type: string, mask: SessionStoreMask | null, form: MaskedForm): T {
	return maskFieldsAt(fields, POSITIONS.entry, type, mask, form);
}

/** {@link maskEntryFields} for fields of a `message` entry's message of `role`. */
export function maskMessageFields<T>(fields: T, role: string, mask: SessionStoreMask | null, form: MaskedForm): T {
	return maskFieldsAt(fields, POSITIONS.message, role, mask, form);
}

/** `fields`, read in `form`, masked at `at` as an object there whose `type` or `role` is `tag`. */
function maskFieldsAt<T>(fields: T, at: Position, tag: string, mask: SessionStoreMask | null, form: MaskedForm): T {
	if (mask === null || mask.empty) return fields;
	const walk = new MaskWalk(mask, form);
	if (!isPlainObject(fields)) return maskFreeValue(fields, "", walk) as T;
	return runNested(
		maskObjectAs(fields, walk, at, at.variants === undefined ? undefined : variantOf(tag, at.variants)),
	) as T;
}

/**
 * `value`, read in `form`, with every held secret replaced by its marker, for a stored copy of
 * free data, such as a subagent's yield data: no field in it is kept. The value itself is
 * masked, never dropped.
 */
export function maskStoredData<T>(value: T, mask: TextMask | null, form: MaskedForm = "live"): T {
	return mask === null || mask.empty ? value : (maskFreeValue(value, "", new MaskWalk(mask, form)) as T);
}

/** `update` with its title masked, so the store's title field holds what the title slot holds. */
export function maskTitleUpdate(update: SessionTitleUpdate, mask: SessionStoreMask | null): SessionTitleUpdate {
	if (mask === null || update.title === undefined) return update;
	const title = mask.maskText(update.title);
	return title === update.title ? update : { ...update, title };
}

/**
 * `value`, free content under `key` of its holder (an array index as a number), masked in the form
 * `stringifyJson` writes it, but for an image's blob reference (KR14). A primitive, a plain object
 * or a real array is returned as itself when masking changes nothing in it. Any other node (a
 * `bigint`, a boxed primitive, a node with `toJSON`, a class instance) comes back as its stored form
 * in plain data, never as itself: the copy's later readers, `prepareEntryForPersistence` (which
 * rebuilds an object from its own keys) and `stringifyJson`, then read the same form the walk masked.
 */
function maskFreeValue(value: unknown, key: string | number, walk: MaskWalk): unknown {
	return walksInto(value) ? runNested(maskFree(value, key, walk)) : maskScalar(value, key, walk);
}

/**
 * Whether masking `value` as free content walks into it ({@link maskFree}): an object, a bigint, or a
 * function with `toJSON`. {@link maskScalar} masks every other value.
 */
function walksInto(value: unknown): value is object | bigint {
	switch (typeof value) {
		case "object":
			return value !== null;
		case "bigint":
			return true;
		case "function":
			// A function is not written unless its `toJSON` gives a value.
			return typeof Reflect.get(value, "toJSON") === "function";
		default:
			return false;
	}
}

/** {@link maskFreeValue} of a `value` the walk does not walk into ({@link walksInto}). */
function maskScalar(value: unknown, key: string | number, walk: MaskWalk): unknown {
	// A number or a boolean is written as it is; `undefined`, a symbol or a function without `toJSON` not at all.
	if (typeof value !== "string") return value;
	return keptImageSite(value, key, walk) === undefined ? walk.text(value) : value;
}

/** The step that masks `value`, which the walk walks into ({@link walksInto}), as {@link maskFreeValue} does. */
function maskFree(value: object | bigint, key: string | number, walk: MaskWalk): NestedWalk {
	if (typeof value === "bigint" || typeof value === "function") return maskStoredForm(value, key, walk);
	if (isPlainObject(value)) return maskFreeObject(value, walk, key);
	if (isRealArray(value)) return maskArray(value, walk, undefined, false, key);
	return maskStoredForm(value, key, walk);
}

/**
 * `value`, a node `stringifyJson` does not write as itself, masked as the plain data `stringifyJson`
 * writes for it under `key`, read back as free content: that data holds no `toJSON` and no
 * function, and is `undefined` when nothing is written. A node `stringifyJson` cannot write (a
 * boxed `BigInt`, a cycle) throws here, so the write fails as it does with masking off.
 */
function* maskStoredForm(value: object | bigint, key: string | number, walk: MaskWalk): NestedWalk {
	// Under the same key, so a `toJSON` gets the key it gets when the session line is written. A
	// plain object always serializes; `ownValue`, so a key nothing is written under reads no
	// `Object.prototype` member.
	const name = String(key);
	const holder: Record<string, unknown> = JSON.parse(stringifyDeepJson({ [name]: value }, { bigintAsString: true })!);
	const stored = ownValue(holder, name);
	return walksInto(stored) ? yield maskFree(stored, name, walk) : maskScalar(stored, name, walk);
}

/** Whether `value` is a plain object: an `Object` or `null` prototype, no callable `toJSON`, not a boxed primitive. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return (
		(prototype === Object.prototype || prototype === null) &&
		typeof Reflect.get(value, "toJSON") !== "function" &&
		!isBoxedPrimitive(value)
	);
}

/** Whether `value` is a real array, written as its elements: no callable `toJSON`. */
function isRealArray(value: unknown): value is unknown[] {
	return Array.isArray(value) && typeof Reflect.get(value, "toJSON") !== "function";
}

/** `value`, a plain object, masked at `at`, or {@link DROP} when `at` is a carrier whose text masking changed. */
function* maskChild(value: Record<string, unknown>, walk: MaskWalk, at: Position): NestedWalk {
	const before = walk.replacements;
	const next = yield maskObject(value, walk, at);
	return at.carrier && walk.replacements > before ? DROP : next;
}

/**
 * `items`, an array in its stored form under `arrayKey` of its holder, masked: with `at`, each
 * plain-object element at `at`; with `keepStrings`, each primitive-string element kept; every other
 * element free content. A plain object ({@link maskFreeObject}), a string (KR14: an image URL's
 * blob reference, {@link keptImageSite}) and, in a cold entry's record, a nested array sit under
 * `arrayKey`.
 */
function* maskArray(
	items: unknown[],
	walk: MaskWalk,
	at: Position | undefined,
	keepStrings: boolean,
	arrayKey: string | number,
): NestedWalk<unknown[]> {
	walk.path.enter(items);
	let copy: unknown[] | undefined;
	let droppedPair: unknown;
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		let next: unknown;
		if (typeof item === "string") {
			next = keepStrings ? item : maskScalar(item, arrayKey, walk);
		} else if (at !== undefined && isPlainObject(item)) {
			const before = walk.replacements;
			next = yield maskChild(item, walk, at);
			// KR10: the siblings of a server-tool block go with it only when masking changed text in it.
			if (
				walk.replacements > before &&
				at.variants !== undefined &&
				variantOf(item[at.variants.key], at.variants)?.pair
			) {
				droppedPair = item[at.variants.key];
			}
		} else if (at === undefined && isPlainObject(item)) {
			next = yield maskFreeObject(item, walk, arrayKey);
		} else if (walk.form === "record" && isRealArray(item)) {
			// Persistence and a load read a nested array's elements under the outer array's key (KR14).
			next = yield maskArray(item, walk, undefined, false, arrayKey);
		} else {
			next = walksInto(item) ? yield maskFree(item, i, walk) : maskScalar(item, i, walk);
		}
		if (copy === undefined) {
			// `Object.is`: a `NaN` left as it is is unchanged.
			if (Object.is(next, item)) continue;
			copy = items.slice(0, i);
		}
		if (next !== DROP) copy.push(next);
	}
	walk.path.leave(items);
	if (copy === undefined) return items;
	if (droppedPair === undefined || at?.variants === undefined) return copy;
	const { key } = at.variants;
	return copy.filter(item => !isRecord(item) || item[key] !== droppedPair);
}

/** `obj`, an object in its stored form, masked at `at`, a listed position of a plain object, or as free content without one. */
function maskObject(
	obj: Record<string, unknown>,
	walk: MaskWalk,
	at: Position | undefined,
): NestedWalk<Record<string, unknown>> {
	return maskObjectAs(
		obj,
		walk,
		at,
		at?.variants === undefined ? undefined : variantOf(obj[at.variants.key], at.variants),
	);
}

/**
 * `obj`, a plain object of free content under `key` of its holder (an array element under its
 * array's key), masked as free content, but for the blob reference of the image or audio it holds
 * (KR14, {@link keptImageSite}).
 */
function maskFreeObject(
	obj: Record<string, unknown>,
	walk: MaskWalk,
	key: string | number,
): NestedWalk<Record<string, unknown>> {
	return maskObjectAs(obj, walk, undefined, undefined, keptImageSite(obj, key, walk));
}

/**
 * KR14: the site of the image or audio `value`, free content under `key` of its holder (an array
 * element under its array's key), holds as a blob reference where a load resolves it
 * ({@link resolvedImageSiteOf}), or `undefined`: `data` or `result`, a field of `value`, or
 * `image_url` or `audio_url`, `value` itself. In a cold entry's record every such site counts: there
 * the reference is what persistence wrote for the data, where the live entry holds base64 or a data
 * URL. In a live entry only `data` of a `content` block, of an image under `preview`, of an `audio`
 * block under `audio`, or of an `images` or `audios` element counts; a free URL or generated image
 * holds the data a load resolved there. A snapcompact frame,
 * which a load leaves as a reference, and a blob reference anywhere else hold no image a load
 * reads: they are masked as the out-of-position cases of KR7-KR9 mask them.
 */
function keptImageSite(value: unknown, key: string | number, walk: MaskWalk): ImageSite | undefined {
	const site = typeof key === "string" ? resolvedImageSiteOf(value, key) : undefined;
	if (site === undefined || (site !== "data" && walk.form === "live")) return undefined;
	const image = imageAt(value, site);
	return typeof image === "string" && namesBlob(image) ? site : undefined;
}

/** Whether `text` is a whole blob reference, its hash included, not only text that starts as one does. */
function namesBlob(text: string): boolean {
	return isBlobRef(text) && BLOB_HASH_RE.test(text.slice(BLOB_PREFIX.length));
}

/**
 * The string `value` under `key` of `obj`, a plain object at `at` (with its `variant`), kept as far as the list
 * naming `key` says, or {@link DROP}.
 */
function maskFieldText(
	obj: Record<string, unknown>,
	value: string,
	walk: MaskWalk,
	at: Position,
	variant: Position | undefined,
	key: string,
): string | typeof DROP {
	if (listed(at, variant, walk.shared ? "shared" : "strings", key)) return value;
	if (listed(at, variant, "mediaTypes", key)) return maskMediaType(value, walk);
	if (listed(at, variant, "mediaData", key)) return maskMediaData(value, walk);
	if (listed(at, variant, "mediaUrls", key)) return maskMediaUrl(value, walk);
	// Masked, the address would fail each later request that sends it; the data does not.
	if (!walk.shared && listed(at, variant, "mirrors", key)) return obj.data && walk.holdsValue(value) ? DROP : value;
	return walk.text(value);
}

/** `type`, such as `audio/wav;name=a.wav`, with what follows its first `;` masked, and in a share the whole. */
function maskMediaType(type: string, walk: MaskWalk): string {
	if (walk.shared) return walk.text(type);
	const parameters = type.indexOf(";");
	return parameters === -1 ? type : type.slice(0, parameters) + walk.text(type.slice(parameters));
}

/** `data` with a blob reference kept, or the base64 it starts with. */
function maskMediaData(data: string, walk: MaskWalk): string {
	return namesBlob(data) ? data : maskBehindBase64(data, 0, walk);
}

/** `url` with a blob reference or a base64 data URL's payload kept, and any other address masked. */
function maskMediaUrl(url: string, walk: MaskWalk): string {
	if (namesBlob(url)) return url;
	const mark = /^data:/i.test(url) ? url.search(/;base64,/i) : -1;
	if (mark === -1) return walk.text(url);
	const type = url.slice(0, mark);
	const stored = maskMediaType(type, walk);
	const kept = maskBehindBase64(url, mark + ";base64,".length, walk);
	return stored === type ? kept : stored + kept.slice(mark);
}

/**
 * Base64 in either alphabet, with the line breaks and spaces a decoder skips, up to its padding. An MCP server, an ACP
 * client or an imported session can write a payload so, and a rule that matches in it must not break the media. A held
 * value of such characters alone, right behind the payload or after a space, cannot be told from it and is kept.
 */
const BASE64_RUN = /[\w+/\s-]*={0,2}/y;

/** How far before a payload's end the text behind it is read from, for a held value whose first characters are base64 too. */
const PAYLOAD_OVERLAP = 1024;

/** `text` with what follows the base64 at `from` masked: `text` itself, not a copy of megabytes, where nothing changes. */
function maskBehindBase64(text: string, from: number, walk: MaskWalk): string {
	BASE64_RUN.lastIndex = from;
	BASE64_RUN.test(text);
	const end = BASE64_RUN.lastIndex;
	if (end === text.length) return text;
	let start = Math.max(from, end - PAYLOAD_OVERLAP);
	// Not over bytes that a rule matches by themselves: those stay.
	while (walk.holdsValue(text.slice(start, end))) start += Math.ceil((end - start) / 2);
	const rest = text.slice(start);
	const stored = walk.text(rest);
	return stored === rest ? text : text.slice(0, start) + stored;
}

/**
 * {@link maskObject} with `variant`, the row of `at` for `obj`'s `type` or `role`, chosen by the
 * caller, and with the value under `kept`, when given, stored as written.
 */
function* maskObjectAs(
	obj: Record<string, unknown>,
	walk: MaskWalk,
	at: Position | undefined,
	variant: Position | undefined,
	kept?: string,
): NestedWalk<Record<string, unknown>> {
	walk.path.enter(obj);
	const signatureKey = signatureKeyOf(obj, variant);
	const before = walk.replacements;
	let copy: Record<string, unknown> | undefined;
	let maskedContent: string | undefined;
	for (const key in obj) {
		if (!Object.hasOwn(obj, key)) continue;
		const value = obj[key];
		let next: unknown;
		if (key === kept) next = value;
		else if (walksInto(value)) {
			const step = at === undefined ? maskFree(value, key, walk) : maskFieldStep(value, walk, at, variant, key);
			next = step === undefined ? value : yield step;
		} else if (at !== undefined && typeof value === "string") {
			next = maskFieldText(obj, value, walk, at, variant, key);
		} else next = maskScalar(value, key, walk);
		if (copy === undefined) {
			if (Object.is(next, value)) continue;
			copy = copyBefore(obj, key);
		}
		if (next === DROP) continue;
		setOwn(copy, key, next);
		if (key === "content" && typeof next === "string" && next !== value) maskedContent = next;
	}
	walk.path.leave(obj);
	// KR6, KR10: a signed block whose text a value changed no longer matches its signature.
	const unsigned =
		signatureKey !== undefined &&
		(walk.replacements > before || (variant?.reasoning === true && reasoningHoldsValue(obj[signatureKey], walk)));
	if (copy === undefined) {
		if (!unsigned) return obj;
		copy = copyBefore(obj, undefined);
	}
	if (maskedContent !== undefined && typeof copy.lineCount === "number") {
		copy.lineCount = countNewlines(maskedContent) + 1;
	}
	if (unsigned) Reflect.deleteProperty(copy, signatureKey);
	return copy;
}

/**
 * The step that masks the value under `key` of a plain object at `at` (with its `variant`), one the
 * walk walks into ({@link walksInto}), by the shape `at` declares for `key`, judged on the live
 * value: a value of any other shape is free content. `undefined` for a value `at` keeps whole. A
 * string there is masked by the caller, {@link maskObjectAs}, through {@link maskFieldText}.
 */
function maskFieldStep(
	value: object | bigint,
	walk: MaskWalk,
	at: Position,
	variant: Position | undefined,
	key: string,
): NestedWalk | undefined {
	if (isPlainObject(value)) {
		if (!walk.shared && listed(at, variant, "wholeObjects", key)) return undefined;
		const child = placed(at, variant, "objects", key);
		return child === undefined ? maskFreeObject(value, walk, key) : maskChild(value, walk, child);
	}
	if (isRealArray(value)) {
		if (!walk.shared && listed(at, variant, "stringArrays", key)) return maskArray(value, walk, undefined, true, key);
		return maskArray(value, walk, placed(at, variant, "elements", key), false, key);
	}
	return maskFree(value, key, walk);
}

/** Whether `at`'s `field` list, or its variant's, names `key`. */
function listed(at: Position, variant: Position | undefined, field: ListedField, key: string): boolean {
	return at[field]?.includes(key) === true || variant?.[field]?.includes(key) === true;
}

/** The position `at`'s `field` map, or its variant's, places `key` at, or `undefined` for free data. */
function placed(
	at: Position,
	variant: Position | undefined,
	field: "objects" | "elements",
	key: string,
): Position | undefined {
	const name = ownValue(variant?.[field], key) ?? ownValue(at[field], key);
	return name === undefined ? undefined : POSITIONS[name];
}

/** The rules `variants` adds for an object whose `type` or `role` is `tag`. */
function variantOf(tag: unknown, variants: NonNullable<Position["variants"]>): Position | undefined {
	const variant = typeof tag === "string" ? ownValue(variants.by, tag) : undefined;
	return typeof variant === "string" ? POSITIONS[variant] : variant;
}

function ownValue<V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
	return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

/** The signature key of a signed `thinking`/`text`/`toolCall` block, or `undefined` when it is unsigned. */
function signatureKeyOf(obj: Record<string, unknown>, variant: Position | undefined): string | undefined {
	const key = variant?.signature;
	if (key === undefined) return undefined;
	const signature = obj[key];
	return typeof signature === "string" && signature.length > 0 ? key : undefined;
}

/**
 * Whether `signature` is an OpenAI Responses reasoning item (JSON with `type: "reasoning"`) whose
 * `summary[].text` or `content[].text` holds a value. Its `encrypted_content` is never scanned.
 */
function reasoningHoldsValue(signature: unknown, walk: MaskWalk): boolean {
	if (typeof signature !== "string" || !/^\s*\{/.test(signature)) return false;
	const item = tryParseJson(signature);
	return (
		isRecord(item) &&
		item.type === "reasoning" &&
		(textsHoldValue(item.summary, walk) || textsHoldValue(item.content, walk))
	);
}

function textsHoldValue(parts: unknown, walk: MaskWalk): boolean {
	if (!Array.isArray(parts)) return false;
	for (const part of parts) {
		if (isRecord(part) && typeof part.text === "string" && walk.holdsValue(part.text)) return true;
	}
	return false;
}

/** A copy of `obj`'s own keys that come before `stop` (all of them when `stop` is `undefined`). */
function copyBefore(obj: Record<string, unknown>, stop: string | undefined): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const key in obj) {
		if (key === stop) break;
		if (Object.hasOwn(obj, key)) setOwn(copy, key, obj[key]);
	}
	return copy;
}

/** Assign an own data property, so a parsed `__proto__` key stays a field rather than a prototype. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
	} else {
		target[key] = value;
	}
}
