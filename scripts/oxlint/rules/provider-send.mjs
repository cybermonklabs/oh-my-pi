// omp/provider-send: one send point for every provider request of the coding agent.
//
// `packages/coding-agent/src/session/provider-send.ts` is the only file of `packages/coding-agent/src` that may
// import or call a provider entry point: an export that puts a model request on a provider's wire. Every send
// function of that module takes a ticket: a request that carries conversation text takes one only from the
// session's request builder, and a request that carries none names its use in `NO_CONVERSATION_REQUESTS`
// (`packages/coding-agent/src/session/session-request-census.ts`) through `noConversation("<key>")`. So a request
// that skips the module skips its ticket check, and this rule finds it. Outside that one file it reports:
//
// - a value import or re-export of a provider entry point (`PI_AI_SENDS`; every value export of
//   `@oh-my-pi/pi-ai/providers/*` but the helpers in `PROVIDER_HELPERS`; pi-agent-core's `CORE_SENDS`);
// - a namespace import, default import, `export *`, `import()`, `require` or `import x = require()` of a module of
//   `@oh-my-pi/pi-ai` or `@oh-my-pi/pi-agent-core` whose names the rule cannot resolve, unless the module holds no
//   entry point (`NO_SEND_MODULES`);
// - `new Agent(` (pi-agent-core, whose default `streamFn` is `streamSimple`) without an explicit `streamFn`, a call
//   of pi-agent-core's `instrumentedCompleteSimple`, `compact`, `generateBranchSummary` or
//   `generateHandoffFromContext` without its send override (`CORE_SEND_OVERRIDES`; their default is
//   `completeSimple`), a class that extends `Agent`, and any other use of these bindings as a value;
// - a `noConversation(` call whose argument is not a string literal key of `NO_CONVERSATION_REQUESTS`, whose file is
//   not that key's `file`, or whose key an earlier call of the same file already used (one key per use site); and
//   any other use of `noConversation` as a value.
//
// What is an entry point: an export that sends a model request (chat streams and completions, judgments, embeddings,
// reranks, images, speech, transcription, video), opens or prewarms a model connection, forwards a client's
// requests to a provider (the auth gateway), or is the guard or transport a direct model request goes through
// (`guardModelRequest`, `transportFetch`). Requests that carry no model input are not sends here: OAuth and token
// exchange, usage and credit reads, model lists, key validation and account profiles have no parameter that can
// hold conversation text. A new export of pi-ai that sends a model request belongs in `PI_AI_SENDS`; a new helper of
// `providers/*` that sends none belongs in `PROVIDER_HELPERS`. `import type` and type-only specifiers are allowed
// everywhere. Raw `fetch` to a provider URL without the model-call guard is beyond what an import rule can see.
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { repoPath } from "../repo-path.mjs";

const SCOPE = "packages/coding-agent/src/";
const SEND_MODULE = "packages/coding-agent/src/session/provider-send.ts";
const CENSUS_FILE = "packages/coding-agent/src/session/session-request-census.ts";
const CENSUS_NAME = "NO_CONVERSATION_REQUESTS";
const REPOSITORY = path.resolve(import.meta.dirname, "../../..");

/** pi-ai's entry points outside `providers/*`, by export name (read from packages/ai/src/index.ts and its subpaths). */
const PI_AI_SENDS = new Set([
	// stream.ts
	"stream",
	"complete",
	"streamSimple",
	"completeSimple",
	// judgment/
	"chatTextBackend",
	"createNativeJudge",
	"NativeJudge",
	// embeddings/
	"embed",
	"embedOpenAI",
	// images/
	"generateImage",
	"generateFactoryDroidImage",
	"generateAntigravityImage",
	"generateGoogleImage",
	"generateHostedImage",
	"generateOpenAIImage",
	"generateOpenRouterImage",
	"postJson",
	"postMultipart",
	// rerank/
	"rerank",
	"rerankOpenRouter",
	// speech/
	"synthesizeSpeech",
	"synthesizeOpenAiSpeech",
	"synthesizeXaiSpeech",
	"postSpeechRequest",
	// transcription/
	"transcribeAudio",
	"transcribeOpenAI",
	// video/
	"submitVideo",
	"pollVideo",
	"downloadVideo",
	"submitOpenRouterVideo",
	"pollOpenRouterVideo",
	"downloadOpenRouterVideo",
	// model-call-guard.ts: the guard a direct model request goes through
	"guardModelCall",
	"guardModelRequest",
	"guardedRequestUrl",
	"assertModelCallAllowed",
	// utils/transport-fetch.ts, utils/openai-http.ts: the fetch every inference request goes through
	"transportFetch",
	"withTransportFetch",
	"fetchAuthorizedAtWire",
	"postOpenAIStream",
	// auth-gateway/: forwards its clients' requests to providers
	"createAuthGatewayRouter",
	"startAuthGateway",
	"handleEmbeddings",
	"handleImageGenerations",
	"handleImageEdits",
	"handleRerank",
	"handleSpeech",
	"handleSystemOne",
	"handleTranscriptions",
	"handleVideoSubmit",
	"handleVideoPoll",
	"handleVideoContent",
]);

/** The entry points the package root `@oh-my-pi/pi-ai` exports: what a file's `export *` of the root re-exports. */
const ROOT_SENDS = [
	"NativeJudge",
	"chatTextBackend",
	"complete",
	"completeSimple",
	"createNativeJudge",
	"downloadOpenRouterVideo",
	"downloadVideo",
	"embed",
	"embedOpenAI",
	"generateAntigravityImage",
	"generateFactoryDroidImage",
	"generateGoogleImage",
	"generateHostedImage",
	"generateImage",
	"generateOpenAIImage",
	"generateOpenRouterImage",
	"pollOpenRouterVideo",
	"pollVideo",
	"postSpeechRequest",
	"rerank",
	"rerankOpenRouter",
	"stream",
	"streamSimple",
	"submitOpenRouterVideo",
	"submitVideo",
	"synthesizeOpenAiSpeech",
	"synthesizeSpeech",
	"synthesizeXaiSpeech",
	"transcribeAudio",
	"transcribeOpenAI",
];

/**
 * The value exports of `@oh-my-pi/pi-ai/providers/*` that put nothing on a wire: predicates, wire-shape helpers,
 * provider state and configuration. Every other value import of a provider module is an entry point (each
 * provider's stream function, prewarm and transport).
 */
const PROVIDER_HELPERS = new Set([
	"XAI_DEFAULT_BASE_URL",
	"SENSITIVE_TOKEN_RE",
	"adoptFactoryReplay",
	"anthropicHostRunsTool",
	"applySessionHeader",
	"bedrockSendsForcedToolChoice",
	"buildAnthropicSystemBlocks",
	"clearAnthropicFastModeFallback",
	"clearProviderFallbacks",
	"configureCodexAccessPrograms",
	"configureCredentialRedaction",
	"configureProviderStoreResponses",
	"cursorRawReadPath",
	"decodeDataUri",
	"filterAppendOnlyMessages",
	"getAppleFoundationModelsAvailability",
	"getMetadataGoogleAccessToken",
	"isAnthropicFastModeFallbackDisabled",
	"isAnthropicMessagesModel",
	"isAnthropicServerToolHistoryBlock",
	"isAppendOnlyModel",
	"isEmptyErrorTurn",
	"isOpenAICodexWebSocketPreferred",
	"isOpenAIToolsModel",
	"isProviderFallback",
	"isRedirectedOpenAIModel",
	"isReplayTurnBoundary",
	"isSameModelTurn",
	"isSurvivingAssistant",
	"latestHistoryRewriteAt",
	"mapOpenAIResponsesToolChoiceForTools",
	"omitUndefinedArgs",
	"onProviderFallback",
	"openAICompletionsSendsNonDefaultToolChoice",
	"openAIResponsesReplaysNativeHistory",
	"openAIToolsApi",
	"piEscapeRegexLiteral",
	"piGrepSkip",
	"piJoinPath",
	"piLimit",
	"piLsPath",
	"piReadPath",
	"piTimeout",
	"providerFallbacks",
	"replaysNativeResponsesHistory",
	"resetOpenAICodexHistoryAfterCompaction",
	"resolveCodexResponsesUrl",
	"resolveXaiBaseUrl",
	"restoreAnthropicFallback",
	"restoreOpenAICompletionsStrictToolsFallback",
	"restoreOpenAIResponsesStrictToolsFallback",
	"sendsConfigurationUpdates",
	"sendsImageInputOnWire",
	"setCodexAttestationProvider",
	"shellDeadlineSeconds",
	"shouldDropTruncatedThinkingOnlyAssistant",
	"signRequest",
	"toGeminiTools",
	"wireModel",
	"withCredentialRedaction",
	"withOpenAIVendorBaseUrl",
	"withoutUnreplayedBlocks",
	"wrapFetchForCch",
]);

/** pi-agent-core's exports that send with `streamSimple`/`completeSimple` or their own fetch, with no override. */
const CORE_SENDS = new Set([
	"agentLoop",
	"agentLoopContinue",
	"agentLoopDetailed",
	"agentLoopContinueDetailed",
	"streamProxy",
	"generateHandoff",
	"generateSummary",
	"requestAnthropicNativeCompaction",
	"requestCompactionV2Streaming",
	"requestOpenAiRemoteCompaction",
	"requestRemoteCompaction",
]);

/**
 * pi-agent-core's exports that send through an override when given one and through pi-ai's default otherwise: the
 * argument that carries the override, and the keys it must name. `compact`'s remote and provider-native requests
 * fetch on their own and are held only by `beforeDispatch`.
 */
const CORE_SEND_OVERRIDES = {
	Agent: { construct: true, arg: 0, keys: ["streamFn"] },
	instrumentedCompleteSimple: { construct: false, arg: 3, keys: ["completeImpl"] },
	compact: { construct: false, arg: 5, keys: ["completeImpl", "beforeDispatch"] },
	generateBranchSummary: { construct: false, arg: 1, keys: ["completeImpl"] },
	generateHandoffFromContext: { construct: false, arg: 2, keys: ["completeImpl"] },
};

/** Static members of `Agent` a file may read: they construct nothing and send nothing. */
const AGENT_STATIC_READS = new Set(["executingRunOrdinal"]);

/** Modules whose every name the rule may take unresolved (namespace, default or dynamic import): no entry point. */
const NO_SEND_MODULES = [
	/^@oh-my-pi\/pi-ai\/(error|oauth|registry|usage|dialect|utils\/schema)(\/.*)?$/,
	/^@oh-my-pi\/pi-ai\/(types|env-api-key|refusal-walk|utils\/proxy|utils\/block-symbols|utils\/retry-after)$/,
	/^@oh-my-pi\/pi-agent-core\/(types|compaction\/(messages|message-cache|pruning|tool-protection))$/,
];

const PI_AI = /^@oh-my-pi\/pi-ai(\/.*)?$/;
const PI_AI_PROVIDERS = /^@oh-my-pi\/pi-ai\/providers\//;
const CORE = /^@oh-my-pi\/pi-agent-core(\/.*)?$/;

/** The module specifier without a `.js`/`.ts` extension, or undefined for a module this rule does not watch. */
function watched(source) {
	if (typeof source !== "string") return undefined;
	const specifier = source.replace(/\.(js|ts)$/, "");
	return PI_AI.test(specifier) || CORE.test(specifier) ? specifier : undefined;
}

/** Whether `name`, imported by name from `specifier`, is a provider entry point (with no override form). */
function isEntryName(specifier, name) {
	if (PI_AI.test(specifier)) {
		if (PI_AI_PROVIDERS.test(specifier)) return !PROVIDER_HELPERS.has(name);
		return PI_AI_SENDS.has(name);
	}
	return CORE_SENDS.has(name);
}

function holdsNoEntry(specifier) {
	return NO_SEND_MODULES.some(pattern => pattern.test(specifier));
}

/** A string literal's value, or a template literal's with no expressions; undefined otherwise. */
function stringValue(node) {
	if (node?.type === "Literal" && typeof node.value === "string") return node.value;
	if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
	return undefined;
}

function propertyName(node) {
	if (node.type === "Identifier") return node.name;
	return stringValue(node);
}

/** Whether `node` is a value that cannot be an override: `undefined`, `void 0`, `null`. */
function isAbsentValue(node) {
	return (
		(node.type === "Identifier" && node.name === "undefined") ||
		(node.type === "Literal" && node.value === null) ||
		(node.type === "UnaryExpression" && node.operator === "void")
	);
}

// --- the census of no-conversation requests --------------------------------------------------------------------

/** Per repository root: the parsed census, or the reason it could not be read. */
const censusCache = new Map();

/** Skips a string, template or comment starting at `i`; returns the index after it, or `i` when none starts there. */
function skipToken(text, i) {
	const c = text[i];
	if (c === '"' || c === "'" || c === "`") {
		let j = i + 1;
		while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
		return j + 1;
	}
	if (c === "/" && text[i + 1] === "/") {
		const end = text.indexOf("\n", i);
		return end === -1 ? text.length : end + 1;
	}
	if (c === "/" && text[i + 1] === "*") {
		const end = text.indexOf("*/", i + 2);
		return end === -1 ? text.length : end + 2;
	}
	return i;
}

/** The index of the `}` that closes the `{` at `open`. */
function closingBrace(text, open) {
	let depth = 0;
	for (let i = open; i < text.length;) {
		const next = skipToken(text, i);
		if (next !== i) {
			i = next;
			continue;
		}
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return i;
		i++;
	}
	return -1;
}

/** `{ entries: Map<key, file> }` or `{ error }`: the census object's top-level entries and each one's `file`. */
function readCensus(root) {
	if (censusCache.has(root)) return censusCache.get(root);
	let result;
	const file = path.join(root, CENSUS_FILE);
	if (!existsSync(file)) {
		result = { error: `${CENSUS_FILE} does not exist` };
	} else {
		const text = readFileSync(file, "utf8");
		const declaration = new RegExp(`\\b(?:const|let|var)\\s+${CENSUS_NAME}\\b[^=]*=\\s*\\{`).exec(text);
		if (!declaration) {
			result = { error: `${CENSUS_FILE} declares no \`${CENSUS_NAME} = {\`` };
		} else {
			const open = declaration.index + declaration[0].length - 1;
			const close = closingBrace(text, open);
			result =
				close === -1
					? { error: `${CENSUS_NAME} in ${CENSUS_FILE} does not close` }
					: parseEntries(text, open, close);
		}
	}
	censusCache.set(root, result);
	return result;
}

/** The top-level `key: { file: "...", ... }` entries between the braces at `open` and `close`. */
function parseEntries(text, open, close) {
	const entries = new Map();
	let i = open + 1;
	while (i < close) {
		const next = skipToken(text, i);
		if (next !== i && text[i] !== '"' && text[i] !== "'") {
			i = next;
			continue;
		}
		if (/[\s,]/.test(text[i])) {
			i++;
			continue;
		}
		const key = /^(?:"([^"\\]+)"|'([^'\\]+)'|([A-Za-z_$][\w$]*))\s*:\s*\{/.exec(text.slice(i, close));
		if (!key) return { error: `${CENSUS_NAME} in ${CENSUS_FILE} has an entry the rule cannot read at offset ${i}` };
		const name = key[1] ?? key[2] ?? key[3];
		const valueOpen = i + key[0].length - 1;
		const valueClose = closingBrace(text, valueOpen);
		const body = text.slice(valueOpen, valueClose + 1);
		const file = /(?:^|[{,\s])file\s*:\s*(?:"([^"\\]*)"|'([^'\\]*)')/.exec(body);
		if (!file)
			return { error: `${CENSUS_NAME} entry \`${name}\` in ${CENSUS_FILE} names no string literal \`file\`` };
		if (entries.has(name)) return { error: `${CENSUS_NAME} in ${CENSUS_FILE} lists \`${name}\` twice` };
		entries.set(name, file[1] ?? file[2]);
		i = valueClose + 1;
	}
	return { entries };
}

// --- the rule ----------------------------------------------------------------------------------------------------

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every provider request of packages/coding-agent/src goes through session/provider-send.ts, and each no-conversation ticket names its use in the census.",
		},
		messages: {
			entry: "`{{name}}` from `{{source}}` puts a request on a provider's wire outside packages/coding-agent/src/session/provider-send.ts. Send it through that module's send functions with a ticket: the session's request builder for a request that carries conversation text, `noConversation(\"<key>\")` with a NO_CONVERSATION_REQUESTS entry for one that carries none.",
			unresolved:
				"{{form}} of `{{source}}`: the provider-send rule cannot tell which names it uses, and the module holds provider entry points. Import the names it uses by name, or send through packages/coding-agent/src/session/provider-send.ts.",
			override:
				"`{{name}}` without an explicit `{{keys}}` sends through pi-ai's default transport, outside packages/coding-agent/src/session/provider-send.ts. Pass `{{keys}}` from that module's sender (the session's, or a `noConversation` ticket's) in an object literal the rule can read.",
			coreValue:
				"`{{name}}` from `{{source}}` is used as a value here ({{use}}); the provider-send rule cannot follow it to the call that sends. Call it directly with its send override, or send through packages/coding-agent/src/session/provider-send.ts.",
			rootStar:
				"`export *` of `@oh-my-pi/pi-ai` re-exports provider entry points this file does not shadow with its own export: `{{names}}`. Export each from this file, built on packages/coding-agent/src/session/provider-send.ts, or export the names it needs by name.",
			ticketKey:
				"`noConversation(` takes one string literal key of NO_CONVERSATION_REQUESTS in packages/coding-agent/src/session/session-request-census.ts; this argument is not one the rule can read.",
			ticketUnknown:
				'`noConversation("{{key}}")`: NO_CONVERSATION_REQUESTS in packages/coding-agent/src/session/session-request-census.ts has no `{{key}}`. Add the entry with this file and what the request sends, and why no conversation text is in it.',
			ticketFile:
				'`noConversation("{{key}}")` in {{file}}, but its NO_CONVERSATION_REQUESTS entry names {{owner}}. Each key is one use site: add an entry for this file.',
			ticketReused:
				'`noConversation("{{key}}")` again in this file: each NO_CONVERSATION_REQUESTS key names one use site. Add a key for this site.',
			ticketCensus: "`noConversation(` cannot be checked: {{reason}}.",
			ticketValue:
				'`noConversation` is used as a value here; the provider-send rule cannot check which key reaches the send. Call `noConversation("<key>")` at the use site.',
			censusFile:
				"NO_CONVERSATION_REQUESTS entry `{{key}}` names {{file}}, which is not a file of packages/coding-agent/src.",
		},
		schema: [],
	},
	create(context) {
		const file = repoPath(context);
		if (!file.startsWith(SCOPE)) return {};
		const root = context.settings?.omp?.root ?? REPOSITORY;
		const allowed = file === SEND_MODULE;
		/** Local binding name -> { name, source } of pi-agent-core's override senders. */
		const coreBindings = new Map();
		/** Local names bound to `noConversation`. */
		const ticketBindings = new Set(["noConversation"]);
		const usedKeys = new Set();
		/** Per name, the object literal of each `const name = {` in this file. */
		const objectConsts = new Map();
		/** This file's `export * from "@oh-my-pi/pi-ai"` declarations, and every name it exports itself. */
		const rootStars = [];
		const localExports = new Set();

		const report = (node, messageId, data) => context.report({ node, messageId, data });

		/** Report each entry point among `names` (`[{ node, name }]`) taken from `specifier`. */
		function checkNames(specifier, names) {
			if (allowed) return;
			for (const { node, name } of names) {
				if (isEntryName(specifier, name)) report(node, "entry", { name, source: specifier });
			}
		}

		/** An unresolved form: allowed for a module with no entry point and in the send module. */
		function checkUnresolved(node, specifier, form) {
			if (allowed || holdsNoEntry(specifier)) return;
			report(node, "unresolved", { form, source: specifier });
		}

		/** Bind a named import's local name when it is pi-agent-core's override sender or `noConversation`. */
		function bind(specifier, imported, local) {
			if (CORE.test(specifier) && Object.hasOwn(CORE_SEND_OVERRIDES, imported)) {
				coreBindings.set(local, { name: imported, source: specifier });
			}
		}

		/** The names an object pattern destructures, or undefined when it has a rest or computed key. */
		function patternNames(pattern) {
			const names = [];
			for (const property of pattern.properties) {
				if (property.type !== "Property" || property.computed) return undefined;
				const name = propertyName(property.key);
				if (name === undefined) return undefined;
				names.push({
					node: property,
					name,
					local: property.value.type === "Identifier" ? property.value.name : undefined,
				});
			}
			return names;
		}

		/**
		 * What `import()` / `require()` at `node` binds: `{ pattern }` for a destructuring the rule reads,
		 * `{ member }` for `(await import(x)).name`, or undefined.
		 */
		function dynamicTarget(node) {
			let current = node;
			let parent = current.parent;
			let index;
			if (parent?.type === "ArrayExpression") {
				const call = parent.parent;
				const callee = call?.type === "CallExpression" ? call.callee : undefined;
				if (
					callee?.type === "MemberExpression" &&
					!callee.computed &&
					callee.object.type === "Identifier" &&
					callee.object.name === "Promise" &&
					callee.property.name === "all" &&
					call.arguments[0] === parent
				) {
					index = parent.elements.indexOf(current);
					current = call;
					parent = call.parent;
				} else {
					return undefined;
				}
			}
			if (parent?.type === "AwaitExpression") {
				current = parent;
				parent = current.parent;
			}
			if (
				index === undefined &&
				parent?.type === "MemberExpression" &&
				parent.object === current &&
				!parent.computed
			) {
				return { member: parent.property };
			}
			if (parent?.type !== "VariableDeclarator" || parent.init !== current) return undefined;
			let id = parent.id;
			if (index !== undefined) {
				if (id.type !== "ArrayPattern") return undefined;
				id = id.elements[index];
			}
			if (id?.type === "ObjectPattern") return { pattern: id };
			return undefined;
		}

		function checkDynamic(node, specifier, form) {
			const target = dynamicTarget(node);
			if (target?.member) {
				const name = target.member.name;
				checkNames(specifier, [{ node: target.member, name }]);
				if (!allowed && CORE.test(specifier) && Object.hasOwn(CORE_SEND_OVERRIDES, name)) {
					report(target.member, "coreValue", { name, source: specifier, use: form });
				}
				return;
			}
			const names = target?.pattern ? patternNames(target.pattern) : undefined;
			if (!names) {
				checkUnresolved(node, specifier, form);
				return;
			}
			checkNames(specifier, names);
			for (const { node: property, name, local } of names) {
				if (!allowed && CORE.test(specifier) && Object.hasOwn(CORE_SEND_OVERRIDES, name)) {
					report(property, "coreValue", { name, source: specifier, use: form });
				}
				if (name === "noConversation" && local) ticketBindings.add(local);
			}
		}

		/** The object literal `node` is, or the one `const node = {` declares once in this file. */
		function objectLiteral(node) {
			if (node?.type === "ObjectExpression") return node;
			if (node?.type === "Identifier") {
				const literals = objectConsts.get(node.name);
				if (literals?.length === 1) return literals[0];
			}
			return undefined;
		}

		/** Whether `object` names `key` with a value that can be an override. */
		function namesKey(object, key) {
			return object.properties.some(
				property =>
					property.type === "Property" &&
					!property.computed &&
					propertyName(property.key) === key &&
					!isAbsentValue(property.value),
			);
		}

		function checkOverride(node, binding) {
			if (allowed) return;
			const spec = CORE_SEND_OVERRIDES[binding.name];
			const object = objectLiteral(node.arguments[spec.arg]);
			const missing = object ? spec.keys.filter(key => !namesKey(object, key)) : spec.keys;
			if (missing.length > 0) report(node, "override", { name: binding.name, keys: spec.keys.join("` and `") });
		}

		function checkTicket(node) {
			if (node.arguments.length !== 1) {
				report(node, "ticketKey");
				return;
			}
			const key = stringValue(node.arguments[0]);
			if (key === undefined) {
				report(node.arguments[0], "ticketKey");
				return;
			}
			const census = readCensus(root);
			if (census.error) {
				report(node, "ticketCensus", { reason: census.error });
				return;
			}
			const owner = census.entries.get(key);
			if (owner === undefined) report(node, "ticketUnknown", { key });
			else if (owner !== file) report(node, "ticketFile", { key, file, owner });
			else if (usedKeys.has(key)) report(node, "ticketReused", { key });
			usedKeys.add(key);
		}

		const TYPE_PARENTS = new Set([
			"TSTypeReference",
			"TSQualifiedName",
			"TSTypeQuery",
			"TSClassImplements",
			"TSInterfaceHeritage",
			"TSImportType",
		]);

		/** Where an identifier names the binding without using its value. */
		function isNonValueUse(node, parent) {
			if (TYPE_PARENTS.has(parent.type)) return true;
			if (
				parent.type === "ImportSpecifier" ||
				parent.type === "ImportDefaultSpecifier" ||
				parent.type === "ImportNamespaceSpecifier"
			) {
				return true;
			}
			if (parent.type === "MemberExpression" && parent.property === node && !parent.computed) return true;
			if (parent.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) return true;
			if (
				(parent.type === "MethodDefinition" ||
					parent.type === "PropertyDefinition" ||
					parent.type === "TSPropertySignature") &&
				parent.key === node
			) {
				return true;
			}
			if (parent.type === "VariableDeclarator" && parent.id === node) return true;
			if ((parent.type === "FunctionDeclaration" || parent.type === "FunctionExpression") && parent.id === node)
				return true;
			return false;
		}

		return {
			ImportDeclaration(node) {
				if (node.importKind === "type") return;
				for (const item of node.specifiers) {
					if (item.type === "ImportSpecifier" && item.importKind !== "type") {
						if (propertyName(item.imported) === "noConversation") ticketBindings.add(item.local.name);
					}
				}
				const specifier = watched(node.source.value);
				if (!specifier) return;
				const names = [];
				for (const item of node.specifiers) {
					if (item.type === "ImportSpecifier") {
						if (item.importKind === "type") continue;
						const imported = propertyName(item.imported);
						names.push({ node: item, name: imported });
						bind(specifier, imported, item.local.name);
					} else if (item.type === "ImportNamespaceSpecifier") {
						checkUnresolved(item, specifier, `A namespace import \`* as ${item.local.name}\``);
					} else {
						checkUnresolved(item, specifier, `A default import \`${item.local.name}\``);
					}
				}
				checkNames(specifier, names);
			},
			ExportNamedDeclaration(node) {
				for (const item of node.specifiers) localExports.add(propertyName(item.exported));
				const declaration = node.declaration;
				if (declaration?.type === "VariableDeclaration") {
					for (const declarator of declaration.declarations) {
						if (declarator.id.type === "Identifier") localExports.add(declarator.id.name);
					}
				} else if (declaration?.id?.type === "Identifier") {
					localExports.add(declaration.id.name);
				}
				const specifier = watched(node.source?.value);
				if (!specifier || node.exportKind === "type") return;
				const names = node.specifiers
					.filter(item => item.exportKind !== "type")
					.map(item => ({ node: item, name: propertyName(item.local) }));
				checkNames(specifier, names);
				if (!allowed) {
					for (const { node: item, name } of names) {
						if (CORE.test(specifier) && Object.hasOwn(CORE_SEND_OVERRIDES, name)) {
							report(item, "coreValue", { name, source: specifier, use: "a re-export" });
						}
					}
				}
			},
			ExportAllDeclaration(node) {
				const specifier = watched(node.source.value);
				if (!specifier || node.exportKind === "type") return;
				// `export *` of the root re-exports its entry points unless this file shadows each one with its own export.
				if (specifier === "@oh-my-pi/pi-ai" && !node.exported) rootStars.push(node);
				else checkUnresolved(node, specifier, "`export *`");
			},
			ImportExpression(node) {
				const source = stringValue(node.source);
				const specifier = watched(source);
				if (specifier) checkDynamic(node, specifier, "`import()`");
			},
			TSImportEqualsDeclaration(node) {
				const reference = node.moduleReference;
				if (node.importKind === "type" || reference.type !== "TSExternalModuleReference") return;
				const specifier = watched(stringValue(reference.expression));
				if (specifier) checkUnresolved(node, specifier, `\`import ${node.id.name} = require()\``);
			},
			VariableDeclarator(node) {
				if (node.id.type === "Identifier" && node.init?.type === "ObjectExpression") {
					if (!objectConsts.has(node.id.name)) objectConsts.set(node.id.name, []);
					objectConsts.get(node.id.name).push(node.init);
				}
			},
			CallExpression(node) {
				const callee = node.callee;
				if (callee.type === "Identifier" && callee.name === "require" && node.arguments.length === 1) {
					const specifier = watched(stringValue(node.arguments[0]));
					if (specifier) checkDynamic(node, specifier, "`require()`");
					return;
				}
				if (callee.type === "Identifier" && ticketBindings.has(callee.name)) {
					checkTicket(node);
					return;
				}
				if (callee.type === "MemberExpression" && !callee.computed && callee.property.name === "noConversation") {
					checkTicket(node);
					return;
				}
				if (callee.type === "Identifier" && coreBindings.has(callee.name)) {
					const binding = coreBindings.get(callee.name);
					if (!CORE_SEND_OVERRIDES[binding.name].construct) checkOverride(node, binding);
				}
			},
			NewExpression(node) {
				if (node.callee.type === "Identifier" && coreBindings.has(node.callee.name)) {
					const binding = coreBindings.get(node.callee.name);
					if (CORE_SEND_OVERRIDES[binding.name].construct) checkOverride(node, binding);
				}
			},
			Identifier(node) {
				const parent = node.parent;
				if (!parent) return;
				const core = coreBindings.get(node.name);
				const ticket = ticketBindings.has(node.name) && !core;
				if (!core && !ticket) return;
				if (isNonValueUse(node, parent)) return;
				if (core) {
					if (allowed) return;
					const spec = CORE_SEND_OVERRIDES[core.name];
					if (parent.type === "NewExpression" && parent.callee === node && spec.construct) return;
					if (parent.type === "CallExpression" && parent.callee === node && !spec.construct) return;
					if (parent.type === "BinaryExpression" && parent.operator === "instanceof" && parent.right === node)
						return;
					if (
						parent.type === "MemberExpression" &&
						parent.object === node &&
						!parent.computed &&
						spec.construct &&
						AGENT_STATIC_READS.has(parent.property.name)
					) {
						return;
					}
					const use =
						(parent.type === "ClassDeclaration" || parent.type === "ClassExpression") &&
						parent.superClass === node
							? "a class extends it"
							: `in a ${parent.type}`;
					report(node, "coreValue", { name: core.name, source: core.source, use });
					return;
				}
				if (parent.type === "CallExpression" && parent.callee === node) return;
				if (parent.type === "ExportSpecifier" && file === SEND_MODULE) return;
				report(node, "ticketValue");
			},
			"Program:exit"() {
				if (!allowed) {
					for (const star of rootStars) {
						const missing = ROOT_SENDS.filter(name => !localExports.has(name));
						if (missing.length > 0) report(star, "rootStar", { names: missing.join("`, `") });
					}
				}
				if (file !== CENSUS_FILE) return;
				const census = readCensus(root);
				if (census.error) {
					context.report({
						loc: { line: 1, column: 0 },
						messageId: "ticketCensus",
						data: { reason: census.error },
					});
					return;
				}
				for (const [key, owner] of census.entries) {
					if (!owner.startsWith(SCOPE) || !existsSync(path.join(root, owner))) {
						context.report({ loc: { line: 1, column: 0 }, messageId: "censusFile", data: { key, file: owner } });
					}
				}
			},
		};
	},
};
