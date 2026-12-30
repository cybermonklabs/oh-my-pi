// omp/provider-send: every model request leaves through a send module, and coding-agent's through its send point.
//
// `packages/coding-agent/src/session/provider-send.ts` is the send point: every send function of that module takes a
// ticket. A request that carries conversation text takes one only from the session's request builder, and a request
// that carries none names its use in `NO_CONVERSATION_REQUESTS` (`packages/coding-agent/src/session/
// session-request-census.ts`) through `noConversation("<key>")`. So a request that skips the module skips its ticket
// check, and this rule finds it.
//
// Scope: every file of `packages/<name>/src` but pi-ai's (`packages/ai/src`, the provider package itself). In each,
// only the modules `SEND_MODULES` names, each with the reason it may send, may import a send. The rule reports
// elsewhere:
//
// - a value import or re-export of a send: an export whose declaration (followed through re-exports) is
//   - one of pi-ai's or pi-agent-core's that this file classifies as a send (`PI_AI_SENDS`, every value export of
//     pi-ai's `providers/*` but `PI_AI_HELPERS`, `CORE_SENDS`), or that it does not classify at all;
//   - in a module of another package that imports a send itself (a wrapper, such as pi-mnemopi's
//     `callConfiguredCompletion` over pi-ai's `completeSimple`), unless that module is coding-agent's send point or
//     its `SEND_MODULES` entry names the export a non-send. Within one package the rule reads each module's own
//     imports, so a package's modules may share what its send modules export;
// - a namespace import, default import, `export *`, `export * as`, `import()`, `require` or `import x = require()`
//   whose names the rule cannot read, of a module that exports a send;
// - `new Agent(` (pi-agent-core, whose default `streamFn` is `streamSimple`) without an explicit `streamFn`, a call
//   of pi-agent-core's `instrumentedCompleteSimple`, `compact`, `generateBranchSummary` or
//   `generateHandoffFromContext` without its send override (`CORE_SEND_OVERRIDES`; their default is
//   `completeSimple`), a class that extends `Agent`, and any other use of these bindings as a value;
// - in coding-agent, a `noConversation(` call whose argument is not a string literal key of
//   `NO_CONVERSATION_REQUESTS`, whose file is not that key's `file`, or whose key an earlier call of the same file
//   already used (one key per use site); and any other use of `noConversation` as a value.
//
// Each import is resolved to its module file as bun resolves it here: a workspace package's `exports` map, a relative
// path, an index file, a `.ts`/`.tsx` extension (scripts/oxlint/module-graph.mjs). So `../../ai/src/stream` and
// `@oh-my-pi/pi-ai` lead to the same `completeSimple`. `import type` and type-only specifiers are allowed everywhere.
//
// What is a send: an export that sends a model request (chat streams and completions, judgments, embeddings, reranks,
// images, speech, transcription, video), opens or prewarms a model connection, forwards a client's requests to a
// provider (the auth gateway), or is the guard or transport a direct model request goes through
// (`guardModelRequest`, `transportFetch`). Requests that carry no model input are not sends here: OAuth and token
// exchange, usage and credit reads, model lists, key validation and account profiles have no parameter that can hold
// conversation text. Every value export of pi-ai and pi-agent-core is classified here: in pi-ai and pi-agent-core
// files the rule reports each value export these lists do not name (`unclassified`), and it reads an unclassified
// export as a send everywhere else. Raw `fetch` to a provider URL without the model-call guard is beyond what an
// import rule can see.
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { moduleGraph } from "../module-graph.mjs";
import { repoPath } from "../repo-path.mjs";

const PI_AI = "packages/ai/src/";
const CORE = "packages/agent/src/";
const CODING_AGENT = "packages/coding-agent/src/";
const SEND_POINT = "packages/coding-agent/src/session/provider-send.ts";
const CENSUS_FILE = "packages/coding-agent/src/session/session-request-census.ts";
const CENSUS_NAME = "NO_CONVERSATION_REQUESTS";
const REPOSITORY = path.resolve(import.meta.dirname, "../../..");

/**
 * The modules that may import a send, each with why it may. coding-agent's send point is the one module whose
 * exports no importer reads as sends (`gate`): each of its send functions takes a ticket. Any other module here
 * that imports a send is a wrapper for the importers of other packages; `nonSends` names its exports that send
 * nothing, with the reason.
 */
const SEND_MODULES = {
	// coding-agent
	"packages/coding-agent/src/session/provider-send.ts": {
		gate: true,
		reason:
			"the send point: each send function takes a ticket, and holds the pause, the cooldown, the in-flight cap and the cost gate",
	},
	// pi-agent-core: the defaults of its senders, each taken only when the caller passes no override
	"packages/agent/src/agent.ts": {
		reason: "`Agent`'s default `streamFn`, pi-ai's `streamSimple`, when its options give none",
	},
	"packages/agent/src/agent-loop.ts": {
		reason: "the agent loop's default stream function, pi-ai's `streamSimple`, when its config gives none",
	},
	"packages/agent/src/telemetry.ts": {
		reason: "`instrumentedCompleteSimple`'s default, pi-ai's `completeSimple`, when no `completeImpl` is passed",
	},
	"packages/agent/src/compaction/openai.ts": {
		reason:
			"OpenAI remote compaction (`requestOpenAiRemoteCompaction`, `requestRemoteCompaction`): its own guarded transport request, held by the caller's `beforeDispatch`",
	},
	"packages/agent/src/compaction/compaction-v2-streaming.ts": {
		reason:
			"compaction v2 (`requestCompactionV2Streaming`): its own guarded transport request or Codex compaction stream, held by the caller's `beforeDispatch`",
	},
	"packages/agent/src/compaction/bedrock.ts": {
		reason: "the Bedrock compaction request (`prepareBedrockCompactionRequest`) and its transport fetch",
	},
	"packages/agent/src/proxy.ts": {
		reason:
			"the proxy stream (`streamProxy`): its own request to the proxy server, which sends the whole chat turn on, after the model-call guards (read in the step that sends it and before each redirect hop) and the caller's `beforeDispatch`",
	},
	// pi-mnemopi: Mnemopi's own transports. A host that injects its sends through the runtime options (`llm.complete`,
	// `embeddings.provider`, `remoteExtraction`) takes these out of the way; without them, and for a remote endpoint
	// or embedding API the host configures, Mnemopi sends itself, held only by the host's `beforeDispatch`.
	"packages/mnemopi/src/core/local-llm.ts": {
		reason:
			"Mnemopi's completion: the host's `complete` when one is injected, else pi-ai's `completeSimple` with a configured pi-ai model, a guarded request to the configured remote endpoint, or a local model",
	},
	"packages/mnemopi/src/core/embeddings.ts": {
		reason:
			"Mnemopi's embeddings: the injected embedding provider when there is one, else a guarded request to the configured embedding API, or the local model",
		// Its exports but `embed` and `embedQuery` send nothing:
		nonSends: {
			DEFAULT_MODEL: "a constant",
			EMBEDDING_DIM: "a constant",
			available: "whether an embedding source is available (asks the injected provider); embeds nothing",
			availableApi: "whether an embedding API key is configured",
			cosineSimilarity: "vector arithmetic",
			currentEmbeddingModel: "reads the configured model name",
			defaultLocalModelInitializer: "loads the local embedding model; no model request leaves the machine",
			embeddingDimFor: "a model's vector size",
			embeddingsDisabled: "reads the configuration",
			fastembedModelName: "maps a model name",
			getEmbeddingApiCallCountForTests: "a test counter",
			isApiModel: "a predicate on a model name",
			quarantineCorruptModelFile: "renames a corrupt local model file",
			resetEmbeddingProviderForTests: "a test reset",
			resetEmbeddingStateForTests: "a test reset",
			setEmbeddingProvider: "sets the injected provider",
			setEmbeddingProviderForTests: "sets the injected provider in tests",
			setLocalModelInitializer: "sets the local model loader",
			setLocalModelInitializerForTests: "sets the local model loader in tests",
		},
	},
	"packages/mnemopi/src/core/remote-dispatch.ts": {
		reason:
			"the fetch behind the host's dispatch hold that Mnemopi's remote requests go through, after the model-call guard",
	},
	"packages/mnemopi/src/core/extraction/client.ts": {
		reason:
			"Mnemopi's remote fact extraction (`ExtractionClient`): its own request to the configured chat-completions endpoint, after the model-call guards (read in the step that sends it and before each redirect hop)",
		// Its exports but `ExtractionClient` send nothing:
		nonSends: {
			DEFAULT_EXTRACTION_MODEL: "a constant",
			FALLBACK_MODELS: "a constant",
			OPENROUTER_BASE_URL: "a constant",
		},
	},
};

// --- what pi-ai and pi-agent-core export -----------------------------------------------------------------------

/** pi-ai's sends outside `providers/*`, by export name. */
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
	// images/: the senders and their shared post helpers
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
	"guardedFetch",
	"assertModelCallAllowed",
	// utils/transport-fetch.ts, utils/openai-http.ts, utils/dispatch-hold.ts: the fetch inference requests go through
	"transportFetch",
	"withTransportFetch",
	"fetchAuthorizedAtWire",
	"postOpenAIStream",
	"fetchWithRetryUnlessRefused",
	// registry/bedrock-mantle.ts: a provider transport, which prepares the request a stream sends
	"bedrockMantleTransport",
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

/** pi-ai's modules whose every value export is a send but `PI_AI_HELPERS`: each provider's stream, prewarm, transport. */
const PI_AI_SEND_MODULES = /^providers\//;

/** The value exports of pi-ai's `providers/*` that put nothing on a wire, by reason. */
const PI_AI_HELPERS = groups({
	"predicates, wire-shape helpers, provider state and configuration": [
		"SENSITIVE_TOKEN_RE",
		"XAI_DEFAULT_BASE_URL",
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
	],
	"the Anthropic exports of the package root: identity and metadata ids, tool-name prefixes, base URLs and the hosts a request reaches, session-state keys, slow-mode headers, and the account profiles client":
		[
			"ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY",
			"ANTHROPIC_PROVIDER_SESSION_STATE_KEY",
			"ANTHROPIC_SLOW_USAGE_LIMIT",
			"ANTHROPIC_USAGE_LIMIT_HEADER",
			"AnthropicUserProfilesClient",
			"anthropicProviderSessionStateKey",
			"applyClaudeToolPrefix",
			"deriveClaudeDeviceId",
			"extractClaudeMetadataSessionId",
			"generateClaudeCloakingUserId",
			"isClaudeCloakingUserId",
			"normalizeAnthropicBaseUrl",
			"parseAnthropicProviderSessionStateKey",
			"parseAnthropicSlowModeHeaders",
			"reachesBudgetedHost",
			"reachesOfficialEndpoint",
			"readAnthropicMetadataAccountId",
			"readAnthropicMetadataString",
			"resetAnthropicThreads",
			"resolveAnthropicMetadataUserId",
			"resolveDirectAnthropicBaseUrl",
			"stripClaudeToolPrefix",
		],
	"what pi-agent-core's tokenizer and compaction read: thinking-replay predicates, compaction support, request-body and tool-shape builders":
		[
			"buildResponsesInput",
			"buildTransformedCodexRequestBody",
			"completionsDropsOwnThinking",
			"convertResponsesAdditionalTools",
			"convertTools",
			"createOpenAICodexCompactionRequestContext",
			"dropsForeignReasoningPayload",
			"dropsForeignThinking",
			"getNativeResponsesHistoryItems",
			"getReplayableNativeResponsesHistoryItems",
			"isFactoryDroidGeminiWire",
			"isLiteLLMThinkingSignature",
			"keepsFactoryGeminiReasoning",
			"ollamaChatDropsOwnThinking",
			"replaysNativeResponsesTurn",
			"resolveAnthropicCompactionEffort",
			"resolveOpenAICompatPolicy",
			"supportsAnthropicCompaction",
			"supportsBedrockConverseCompaction",
		],
});

/** pi-ai's modules whose default export is no send: each dialect's definition. */
const PI_AI_DEFAULT_EXPORTS = /^dialect\//;

const PI_AI_NON_SENDS = groups({
	"the package root's modules: types, service tiers, API and provider registration, credentials and retries around a send the caller passes in, the guard's scope and configuration; no request":
		[
			"ANTHROPIC_THINKING",
			"AUTH_RETRY_MAX_ATTEMPTS",
			"AUTH_RETRY_STEPS",
			"AuthStorage",
			"LOCAL_MESSAGE_FIELDS",
			"ModelCallRefusedError",
			"NO_AUTH_SENTINEL",
			"OPENAI_MAX_OUTPUT_TOKENS",
			"OUTPUT_FALLBACK_BUFFER",
			"RESOLVED_CREDENTIAL_REUSE_MS",
			"RefusalWalk",
			"__providerInFlightForTesting",
			"acquireProviderInFlightPermit",
			"addModelCallGuard",
			"clampOpenAIResponsesImageDetailForReplay",
			"clearCustomApis",
			"coerceServiceTierByFamily",
			"completeOverStream",
			"configureProviderMaxInFlightRequests",
			"createAuthRetryKeyState",
			"createOAuthProvenance",
			"createOpenAIResponsesHistoryPayload",
			"currentModelCallScope",
			"dropMalformedOpenAIResponsesToolCalls",
			"getCustomApi",
			"getEnvApiKey",
			"getEnvApiKeyName",
			"getHeaderCaseInsensitive",
			"getOpenAIResponsesHistoryItems",
			"getOpenAIResponsesHistoryPayload",
			"getPremiumServiceTierRequests",
			"getProviderDetails",
			"heldModelCall",
			"isApiKeyResolver",
			"isImageBlock",
			"isWithinUsageReserve",
			"listProvidersWithEnvKey",
			"mapAnthropicToolChoice",
			"mapGoogleToolChoice",
			"markAfterSiblingWait",
			"modelCallHoldReason",
			"normalizeResponsesToolCallId",
			"normalizeSystemPrompts",
			"openAICompletionsReasoningOptions",
			"parseServiceTier",
			"preferAuthRetryError",
			"realizesPriorityServiceTier",
			"recordAuthRetryKeySent",
			"refusalSkipsRoute",
			"registerCustomApi",
			"requestMethod",
			"resetAccountScopedProviderSessionState",
			"resolveApiKeyOnce",
			"resolveCacheRetention",
			"resolveModelServiceTier",
			"resolveNextAuthRetryKey",
			"resolveRetryKey",
			"resolveUsedFraction",
			"resolvedApiKeyBearer",
			"retryTransientCompletion",
			"runInModelCallScope",
			"sanitizeOpenAIResponsesAssistantFallbackItemsForReplay",
			"sanitizeOpenAIResponsesAssistantHistoryItemsForReplay",
			"sanitizeOpenAIResponsesHistoryItemsForReplay",
			"seedApiKeyResolver",
			"serviceTierFamily",
			"shouldSendServiceTier",
			"stripOpenAIResponsesComputerLinkedReasoningIdsForReplay",
			"stripOpenAIResponsesCreatedByForReplay",
			"stripOpenAIResponsesInternalMetadataForReplay",
			"stripOpenAIResponsesOutputOnlyStatusesForReplay",
			"stripUnpairedOpenAIResponsesComputerReasoningIdsForReplay",
			"toProviderContext",
			"truncateResponseItemId",
			"unregisterCustomApis",
			"usageAmountSchema",
			"usageLimitSchema",
			"usageReportSchema",
			"usageResetCreditDetailSchema",
			"usageResetCreditsSchema",
			"usageScopeSchema",
			"usageStatusSchema",
			"usageUnitSchema",
			"usageWindowSchema",
			"withAuth",
			"withOAuthAccess",
		],
	"auth-broker/: the auth broker client, server and schemas; credential snapshots and usage reports, no model request":
		[
			"AUTH_BROKER_API_PREFIX",
			"AUTH_BROKER_CAPABILITIES_HEADER",
			"AUTH_BROKER_CAPABILITY_CODEX_METER_BLOCK_SCOPES",
			"AUTH_BROKER_CAPABILITY_DISABLED_IDENTITY_KEY",
			"AuthBrokerClient",
			"AuthBrokerError",
			"AuthBrokerRefresher",
			"AuthBrokerRemovalNotRecordedError",
			"AuthBrokerStreamUnsupportedError",
			"DEFAULT_AUTH_BROKER_BIND",
			"DEFAULT_REFRESH_INTERVAL_MS",
			"DEFAULT_REFRESH_SKEW_MS",
			"DEFAULT_SERVER_IDLE_TIMEOUT_S",
			"DEFAULT_SNAPSHOT_CACHE_TTL_MS",
			"DEFAULT_STREAM_KEEPALIVE_MS",
			"RemoteAuthCredentialStore",
			"allowAuthBrokerForTests",
			"apiKeyCredentialSchema",
			"clientUsageReportRequestSchema",
			"clientUsageReportResponseSchema",
			"clientUsageSummaryResponseSchema",
			"compareCredentialBlockSnapshots",
			"credentialBlockDeleteRequestSchema",
			"credentialBlockRequestSchema",
			"credentialBlockResponseSchema",
			"credentialBlockSnapshotSchema",
			"credentialBlocksDeleteResponseSchema",
			"credentialDisableRequestSchema",
			"credentialDisableResponseSchema",
			"credentialRefreshResponseSchema",
			"credentialSnapshotEntrySchema",
			"credentialUploadRequestSchema",
			"credentialUploadResponseSchema",
			"disabledCredentialSummarySchema",
			"disabledCredentialsResponseSchema",
			"discoverAuthStorage",
			"flushAuthBrokerSnapshotCacheWrites",
			"getAuthBrokerDeclarationGeneration",
			"getAuthBrokerTokenFilePath",
			"healthzResponseSchema",
			"loadAuthAccountPolicyConfig",
			"loadAuthBrokerAccountPool",
			"oauthCredentialSchema",
			"openAuthCredentialStore",
			"parseGenerationTag",
			"readAuthBrokerSnapshotCache",
			"refresherScheduleSchema",
			"remoteOauthCredentialSchema",
			"resolveAuthBrokerConfig",
			"scheduleAuthBrokerSnapshotCacheWrite",
			"snapshotCredentialSchema",
			"snapshotEntrySchema",
			"snapshotResponseSchema",
			"snapshotStreamEntryEventSchema",
			"snapshotStreamEventSchema",
			"snapshotStreamRemovedEventSchema",
			"snapshotStreamSnapshotEventSchema",
			"startAuthBroker",
			"usageHistoryResponseSchema",
			"usageResponseSchema",
			"usageStaleResponseSchema",
			"writableAuthCredentialSchema",
			"writeAuthBrokerSnapshotCache",
		],
	"auth-gateway/: the gateway's session state, admission and wire types; its forwarding routes are PI_AI_SENDS": [
		"AUTH_GATEWAY_MAX_SESSION_STATES",
		"AuthGatewayClientTable",
		"AuthGatewaySessionStateStore",
		"DEFAULT_AUTH_GATEWAY_BIND",
		"buildGatewayApiKeyResolver",
		"captureRequestHeaders",
		"codedErrorResponse",
		"corsHeaders",
		"gatewayCanServe",
		"gatewayChatAdmission",
		"gatewayModelFetch",
		"gatewayRequestLogFields",
		"gatewayResponseHeaders",
		"hasMisplacedBearer",
		"hashAuthGatewayToken",
		"isAuthorized",
		"isOpenAIReasoningEffort",
		"isOpenAIServiceTier",
		"json",
		"mirrorRequestAbort",
		"noStoreErrorResponse",
		"normalizeClientSessionKey",
		"openAIErrorResponse",
		"parseAuthGatewayClients",
		"readBearerToken",
		"recordGatewayUsage",
		"resolveClientIdentity",
		"resolveGatewayAccount",
		"resolveGatewayApiKey",
		"resolvePromptCacheKey",
		"serveAuthGatewayStdio",
		"timingSafeEqual",
		"withCors",
	],
	"auth/, registry/: OAuth and token exchange, logins, key validation, account profiles, model lists and provider definitions; no parameter holds model input":
		[
			"ACCOUNT_POLICY_BLOCK_SCOPE",
			"ANTHROPIC_OAUTH_GRANT_TTL_MS",
			"ANTIGRAVITY_LOAD_CODE_ASSIST_METADATA",
			"API_KEY_HEADERS_HOOKS",
			"API_KEY_LOGIN_HOOKS",
			"AUTHENTICATED_SENTINEL",
			"AUTH_BLOCK_SCOPE",
			"AccountPolicies",
			"BlockStoreHealth",
			"CUSTOM_LOGIN_HOOKS",
			"CUSTOM_REFRESH_HOOKS",
			"CredentialBlocks",
			"CredentialHealth",
			"CredentialPool",
			"CredentialSelector",
			"DEDUPLICATED_CAUSE_PREFIX",
			"DEFAULT_BLOCK_MS",
			"DEFAULT_USAGE_REQUEST_TIMEOUT_MS",
			"DEFAULT_USAGE_RESERVE_PCT",
			"DELETED_BY_USER",
			"DEVICE_CODE_AFTER_EXCHANGE_HOOKS",
			"DEVICE_CODE_HEADERS_HOOKS",
			"DEVICE_CODE_VALUE_HOOKS",
			"DeclarativeOAuthCodeFlow",
			"ENV_HOOKS",
			"HOOKS",
			"KeyCascade",
			"KeyOverrides",
			"LOGGED_OUT_BY_USER",
			"NEVER_EXPIRES",
			"OAUTH_CODE_AFTER_EXCHANGE_HOOKS",
			"OAUTH_CODE_LOGIN_HOOKS",
			"OAUTH_CODE_VALUE_HOOKS",
			"OAUTH_REFRESH_FAILURE_BACKOFF_MS",
			"OAUTH_REFRESH_SKEW_MS",
			"OAUTH_REQUEST_TIMEOUT_MS",
			"OAuthAccounts",
			"OAuthCallbackFlow",
			"OAuthRefresher",
			"PASTE_CODE_LOGIN_PROVIDERS",
			"POLL_MAX_ATTEMPTS",
			"PROVIDER_REGISTRY",
			"REMOTE_REFRESH_SENTINEL",
			"REPLACED_BY_CAUSE_PREFIX",
			"RateLimits",
			"ResetCredits",
			"SESSION_STICKY_CACHE_PREFIX",
			"SessionAffinity",
			"SqliteAuthCredentialStore",
			"USAGE_FAILURE_BACKOFF_MS",
			"USAGE_HEADER_INGEST_INTERVAL_MS",
			"USAGE_REPORT_TTL_MS",
			"UsageCache",
			"UsageService",
			"amazonBedrockTransport",
			"anthropicIdentityHook",
			"applyAfterExchange",
			"applyUserinfo",
			"assertProviderEnabled",
			"attachFactoryDroidRegion",
			"attachMuseCodeApiKey",
			"authCredentialEquals",
			"buildProviderDefinition",
			"buildRefreshableOauthCredential",
			"buildUsageCredential",
			"buildXAICliBillingUrl",
			"cloudflareAiGatewayTransport",
			"createApiKeyLogin",
			"createDeviceCodeLogin",
			"createNativeSchemeCallbackReceiver",
			"createOAuthCodeLogin",
			"createOpenAICodexAuthorizationUrl",
			"createRefresh",
			"credentialBlockScopesForRequest",
			"credentialDisabledEvent",
			"cursorConnectRequest",
			"cursorSessionHeaders",
			"decodeJwt",
			"decodeJwtPayload",
			"dedupeUsageReports",
			"describeError",
			"devinCliCredentialPaths",
			"exchangeWindsurfCode",
			"extractCursorAccessTokenUserId",
			"extractXAIAccessTokenSubject",
			"fetchAnthropicBootstrapIdentity",
			"fetchCursorAccountEmail",
			"fetchXAIOAuthIdentity",
			"formatOpenAICodexTokenEndpointError",
			"generateCursorAuthParams",
			"generatePKCE",
			"getKimiCommonHeaders",
			"getOAuthApiKey",
			"getOAuthCredentialProvider",
			"getOAuthProvider",
			"getOAuthProviders",
			"getProviderDefinition",
			"getXAICliBillingHeaders",
			"getXAITokenEndpoint",
			"gitLabDuoClearCacheHook",
			"googleAntigravityProjectHook",
			"googleGeminiCliProjectHook",
			"hasAwsCredentialSource",
			"hasRefreshLeases",
			"isAutoDisabledCredential",
			"isCursorTokenExpiringSoon",
			"isRecoverableDisabledCredential",
			"isSameOAuthAccount",
			"isUsageLimitExhausted",
			"isUsageLimitReached",
			"isUserRemovalCause",
			"isXAIAccessTokenExpiring",
			"jsonPath",
			"jwtExpiryMs",
			"loadAfterExchangeHook",
			"loadHeadersHook",
			"loadLoginHook",
			"loadRefreshHook",
			"loginAlibabaCodingPlan",
			"loginAlibabaTokenPlan",
			"loginCloudflareAiGateway",
			"loginCloudflareWorkersAi",
			"loginCursor",
			"loginCursorHook",
			"loginDevinCliHook",
			"loginDevinWindsurfHook",
			"loginGitHubCopilot",
			"loginGitHubCopilotHook",
			"loginKilo",
			"loginMistralVibeSignIn",
			"loginOpenAICodexDevice",
			"loginPerplexity",
			"loginSnowflake",
			"loginXiaomi",
			"mapCredentials",
			"matchesAuthAccountSelector",
			"matchesReplacementCredential",
			"mergeRefreshedCredential",
			"mergeRefreshedOrganizationScope",
			"mergeRefreshedUsageCredential",
			"modelAccountPolicyBlockScope",
			"museCodeTransport",
			"normalizeOAuthCredentialExpiry",
			"normalizeSnowflakeAccountUrl",
			"normalizeUsageFraction",
			"oauthAccountKey",
			"oauthFetch",
			"oauthUsageRequest",
			"openAICodexProfileHook",
			"orderUsageRankedCandidates",
			"parseCallbackInput",
			"parseMuseCodeCredential",
			"parseXAIAccessTokenPayload",
			"planPriority",
			"pollCursorAuth",
			"pollOAuthDeviceCodeFlow",
			"pollOperation",
			"postTokenRequest",
			"providerPauseReason",
			"providerTypeKey",
			"raceSignal",
			"readDevinCliCredentials",
			"refreshCursorHook",
			"refreshCursorToken",
			"refreshGitHubCopilotHook",
			"refreshGitHubCopilotToken",
			"refreshOAuthToken",
			"refreshSnowflakeToken",
			"registerOAuthProvider",
			"remainingUsageFraction",
			"requestMuseCodeKey",
			"requireCoreWeaveProjectHeaders",
			"reserveUsageLimits",
			"resolveAwsBearerToken",
			"resolveAwsRegistryApiKey",
			"resolveCallbackOptions",
			"resolveCredentialIdentityKey",
			"resolveValue",
			"scopedBackoffKey",
			"scopedUsageLimits",
			"serializeCredential",
			"snowflakeTransport",
			"template",
			"throwIfCancelled",
			"throwIfLoginCancelled",
			"unregisterOAuthProvider",
			"unregisterOAuthProviders",
			"usageCacheIdentity",
			"usageReportMetadataValue",
			"usageReportScopeAccountId",
			"usageRequest",
			"usageResetAtMs",
			"validateAnthropicCompatibleApiKey",
			"validateApiKeyAgainstModelsEndpoint",
			"validateOpenAICompatibleApiKey",
			"validateXAIBillingEndpoint",
			"validateXAIEndpoint",
			"windowRequiredDrain",
			"windowResetAt",
			"zaiMintKeyHook",
		],
	"dialect/: tool-call and thinking dialects; they render and parse prompt text, no request": [
		"ANTHROPIC_THINKING_TAG_PREFIXES",
		"AnthropicInbandScanner",
		"DEEPSEEK_TOOL_CALLS_BEGIN",
		"DEEPSEEK_TOOL_CALLS_END",
		"DEEPSEEK_TOOL_CALL_BEGIN",
		"DEEPSEEK_TOOL_CALL_END",
		"DEEPSEEK_TOOL_CALL_TOKENS",
		"DEEPSEEK_TOOL_SEPARATOR",
		"DeepSeekInbandScanner",
		"FencedThinkingScanner",
		"GLMInbandScanner",
		"GeminiInbandScanner",
		"GemmaInbandScanner",
		"HarmonyInbandScanner",
		"HermesInbandScanner",
		"KIMI_ARG_BEGIN",
		"KIMI_CALL_BEGIN",
		"KIMI_CALL_END",
		"KIMI_SECTION_BEGIN",
		"KIMI_SECTION_END",
		"KimiInbandScanner",
		"Qwen3InbandScanner",
		"QwenXmlInbandScanner",
		"TerminatorWait",
		"ThinkingFenceStripper",
		"ThinkingInbandScanner",
		"XmlInbandScanner",
		"asRecord",
		"assistantTranscriptParts",
		"buildArgShapes",
		"buildStringArgsResolver",
		"chatMlTurn",
		"coerceValue",
		"collectSchemaTypes",
		"collectToolResultRun",
		"createInbandScanner",
		"decodeValue",
		"encodeInbandToolHistory",
		"escapeXmlAttr",
		"escapeXmlText",
		"findDeepSeekTemplateToken",
		"geminiTurn",
		"gemmaTurn",
		"getArrayItemSchema",
		"getDialectDefinition",
		"getObjectProperties",
		"harmonyRecipient",
		"isArraySchema",
		"isObjectSchema",
		"isStringOnlySchema",
		"joinUserBodies",
		"jsonTypeOf",
		"kimiCallId",
		"kimiTurn",
		"messageContentText",
		"mintToolCallId",
		"normalizeKimiFunctionName",
		"parseCompleteToolName",
		"parseInbandToolMessage",
		"partialSuffixOverlap",
		"partialSuffixOverlapAny",
		"pyCall",
		"pyValue",
		"renderChatMlTranscript",
		"renderDelimitedThinking",
		"renderDemotedThinking",
		"renderInbandToolPrompt",
		"renderInvoke",
		"renderInvokes",
		"renderLegacyTextTranscript",
		"renderToolCatalog",
		"renderToolExamples",
		"renderToolExamplesJsdoc",
		"renderToolInventory",
		"renderToolResponseResults",
		"resolveToolSchema",
		"stringifyJson",
		"wrapInbandToolStream",
	],
	"error/: error classes, flags and text; they build, classify or print an error": [
		"ALIYUN_MM_GATEWAY_PATTERN",
		"ANTHROPIC_ACCOUNT_POLICY_PATTERN",
		"AbortError",
		"AccountPoolUnavailableError",
		"AnthropicApiError",
		"AnthropicConnectionError",
		"AnthropicConnectionTimeoutError",
		"AnthropicStreamEnvelopeError",
		"ApiKeyRequiredError",
		"AuthGatewayError",
		"AwsCredentialsError",
		"BedrockApiError",
		"CODEX_HTTP_BODY_READ_ERROR_PATTERN",
		"CODEX_NATIVE_LANE_STEER_REJECTED_CODE",
		"CREDIT_BALANCE_BACKOFF_MS",
		"CodexProviderStreamError",
		"CodexWebSocketTransportError",
		"CodexWhitespaceToolCallLoopError",
		"ConfigurationError",
		"CredentialUnavailableError",
		"DevinApiError",
		"EventStreamFrameError",
		"Flag",
		"GeminiCliApiError",
		"GitLabDuoApiError",
		"GitLabDuoWorkflowApiError",
		"GoogleApiError",
		"LLAMA_CPP_TOOL_CALL_PARSE_PATTERN",
		"LoginCancelledError",
		"MissingApiKeyError",
		"OAuthError",
		"OAuthRefreshUnavailableError",
		"OllamaApiError",
		"OnPromptRequiredError",
		"OpenAIHttpError",
		"PYTHON_HTTP2_STREAM_RESET_PATTERN",
		"PYTHON_HTTP_INCOMPLETE_CHUNK_PATTERN",
		"ProviderDisabledError",
		"ProviderHttpError",
		"ProviderResponseError",
		"STREAM_ENVELOPE_ERROR_PREFIX",
		"STREAM_READ_ERROR_PATTERN",
		"StreamTimeoutError",
		"TRANSIENT_TRANSPORT_PATTERN",
		"ToolNotFoundError",
		"ValidationError",
		"WireReadUnsupportedError",
		"__anthropicApiErrorForTesting",
		"applyFinalizeResult",
		"attach",
		"calculateCreditBalanceBackoffMs",
		"calculateRateLimitBackoffMs",
		"callerAbortReason",
		"classify",
		"classifyGatewayError",
		"classifyMessage",
		"classifyNetworkCause",
		"clearErrorText",
		"codexChatGPTAccountPolicyModel",
		"create",
		"createInBandProviderError",
		"createInBandProviderErrorFromText",
		"dispatchRefusalOf",
		"editErrorText",
		"errorDisplayText",
		"errorRetryHeaders",
		"finalize",
		"formatDisplayMessage",
		"httpErrorReason",
		"is",
		"is402BillingCapBody",
		"isAccountPolicyError",
		"isAccountScopedCapText",
		"isAnthropicAccountPolicyText",
		"isAuthRetryableError",
		"isBillingCapUsageLimit",
		"isCacheControlUnsupported",
		"isClinePassSurfaceGateMessage",
		"isCodexChatGPTAccountPolicyError",
		"isCodexSteerRejection",
		"isConcurrencyCapExclusion",
		"isContextOverflow",
		"isCreditBalanceTooLow",
		"isCursorPlanAccountPolicyError",
		"isCyberPolicyRefusal",
		"isDashScopeTokenLimitText",
		"isDefinitiveOAuthFailure",
		"isDispatchRefusal",
		"isFastModeUnsupported",
		"isGitHubCopilotPolicyDenial",
		"isGrammarError",
		"isHeldModelCall",
		"isImmutableLatestThinkingText",
		"isInvalidatedOAuthTokenError",
		"isOAuthExpiry",
		"isOpaqueStatusBody",
		"isPayloadRejection",
		"isProviderRetryableError",
		"isRequestBodyReadTimeout",
		"isResponsesRequestBodyReadTimeout",
		"isRetryableStreamEnvelopeError",
		"isStreamEnvelopeError",
		"isStreamEnvelopeErrorText",
		"isStreamEnvelopeTruncationText",
		"isStreamReadErrorText",
		"isTextAmbiguousContextOverflow",
		"isTransientStatus",
		"isTransientStreamDropError",
		"isTransientStreamParseError",
		"isUsageBackedContextOverflow",
		"isUsageLimit",
		"isUsageLimitOutcome",
		"isUsageLimitStatus",
		"markDispatchRefusal",
		"markHeldModelCall",
		"markReplyOfHeldModelCall",
		"matchesUsageLimitText",
		"namesCyberPolicyRefusal",
		"networkFailureError",
		"networkFailureMessage",
		"parseHttpErrorBody",
		"parseRateLimitReason",
		"recordReplyRefusal",
		"responseErrorCode",
		"responseErrorDetail",
		"responseFailure",
		"retriable",
		"runModelCall",
		"status",
		"stringify",
		"withoutHeldModelCallMark",
	],
	"judgment/: wire shapes, predicates and limits of the judges; the judges themselves are PI_AI_SENDS": [
		"JUDGMENT_CHAT_MAX_TOKENS",
		"JudgmentApiError",
		"JudgmentParseError",
		"TYPESAFE_DEFAULT_MODEL",
		"TYPESAFE_PROVIDER",
		"TextJudge",
		"checkBoxQuestions",
		"checkNativeJudgmentImages",
		"finiteNumber",
		"isJudgmentApi",
		"judgeQuestions",
		"nativeJudgmentAcceptsImages",
		"nativeJudgmentImageBounds",
		"nativeJudgmentSupportsBoxes",
		"nativeJudgmentSupportsImages",
		"openaiDecisionsWire",
		"openrouterDecisionsWire",
		"parseAnswer",
		"parseChoiceReply",
		"parseNoulReply",
		"parseScoreReply",
		"referencedImageAssets",
		"renderJudgmentPrompt",
		"renderJudgmentState",
		"renderQuestion",
		"splitAnswerLines",
		"tokenUsage",
		"typesafeBaseUrl",
		"typesafeModel",
		"typesafeWire",
		"workersAiWire",
	],
	"embeddings/, images/, rerank/, speech/, transcription/, video/: errors, options, limits and predicates; the senders are PI_AI_SENDS":
		[
			"DEFAULT_XAI_BIT_RATE",
			"DEFAULT_XAI_LANGUAGE",
			"DEFAULT_XAI_SAMPLE_RATE",
			"DEFAULT_XAI_VOICE_ID",
			"EmbeddingApiError",
			"FACTORY_DROID_MAX_EDIT_IMAGES",
			"FACTORY_DROID_MAX_REFERENCE_BYTES",
			"ImageApiError",
			"RerankApiError",
			"SPEECH_APIS",
			"SPEECH_FORMATS",
			"SPEECH_FORMAT_MIME_TYPES",
			"SpeechApiError",
			"TranscriptionApiError",
			"VideoApiError",
			"XAI_MAX_EDIT_IMAGES",
			"XAI_MAX_TEXT_LENGTH",
			"decodeImageResponse",
			"defaultImageFetch",
			"embeddedImageDataUrl",
			"emptyUsage",
			"errorMessage",
			"geminiImageContents",
			"geminiImageResult",
			"imageBaseUrl",
			"imageFailureError",
			"imageResponseError",
			"isDataUrlMimeType",
			"isEmbeddedImageContent",
			"isImageGenerationApi",
			"isSpeechApi",
			"modelHeaders",
			"parseAntigravityCredentials",
			"parseImageApiResponse",
			"resolveOpenAIImageSize",
			"resolveXAIResolution",
			"sniffBase64ImageMimeType",
			"toDataUrl",
			"usageFromWire",
			"validateImageInput",
		],
	"usage/: usage, credit and rate-limit reads and account ranking; no model input": [
		"CLAUDE_OAUTH_BETA",
		"DAY_MS",
		"DEFAULT_CLAUDE_API_BASE_URL",
		"DEFAULT_CLAUDE_OAUTH_BASE_URL",
		"DEFAULT_USAGE_PROVIDERS",
		"HOUR_MS",
		"WEEK_MS",
		"alibabaTokenPlanRankingStrategy",
		"alibabaTokenPlanUsageProvider",
		"antigravityRankingStrategy",
		"antigravityUsageProvider",
		"buildClaudeOAuthHeaders",
		"buildUsageAmount",
		"charmHyperUsageProvider",
		"claudeApiUrl",
		"claudeOAuthBaseUrl",
		"claudeOAuthBaseUrls",
		"claudeRankingStrategy",
		"claudeResetClearedBlockScopes",
		"claudeUsageProvider",
		"clinePassUsageProvider",
		"codexRankingStrategy",
		"commandCodeRankingStrategy",
		"commandCodeUsageProvider",
		"consumeClaudeResetCredit",
		"consumeCodexResetCredit",
		"cursorRankingStrategy",
		"cursorUsageProvider",
		"defaultRankingStrategy",
		"defaultUsageProvider",
		"devinUsageProvider",
		"factoryDroidRankingStrategy",
		"factoryDroidUsageProvider",
		"getAntigravityCounterKeyForModel",
		"githubCopilotUsageProvider",
		"googleGeminiCliUsageProvider",
		"kimiRankingStrategy",
		"kimiUsageProvider",
		"listClaudeResetCredits",
		"listCodexResetCredits",
		"minimaxCodeUsageProvider",
		"museCodeUsageProvider",
		"normalizeClaudeApiBaseUrl",
		"normalizeCodexBaseUrl",
		"ollamaCloudUsageProvider",
		"ollamaUsageProvider",
		"openaiCodexUsageProvider",
		"opencodeGoRankingStrategy",
		"opencodeGoUsageProvider",
		"parseClaudeRateLimitHeaders",
		"parseClaudeResetCreditsFromUsagePayload",
		"parseClaudeUsagePayload",
		"parseCodexRateLimitHeaders",
		"parseCursorIndividualUsage",
		"parseCursorUsage",
		"parseFactoryDroidUsage",
		"parseIsoTimestamp",
		"parsePositiveTimestamp",
		"pickSoonestExpiringCredit",
		"scopeAntigravityLimitsForModel",
		"syntheticUsageProvider",
		"umansUsageProvider",
		"usageStatus",
		"xaiOauthRankingStrategy",
		"xaiOauthUsageProvider",
		"zaiRankingStrategy",
		"zaiUsageProvider",
	],
	"utils/: schemas, stream parsing, headers, aborts, proxy configuration and the dispatch hold a request waits on; the fetch requests go through is PI_AI_SENDS":
		[
			"ALL_CCA_TYPE_SPECIFIC_KEYS",
			"AssistantMessageEventStream",
			"CCA_UNSUPPORTED_SCHEMA_FIELDS",
			"CLOUD_CODE_ASSIST_SHARED_SCHEMA_KEYS",
			"CLOUD_CODE_ASSIST_TYPE_SPECIFIC_KEYS",
			"COMBINATOR_KEYS",
			"EMPTY_COMPLETION_BASE_DELAY_MS",
			"EventStream",
			"GEMINI_HEADER_RUNAWAY_THRESHOLD",
			"GeminiHeaderRunDetector",
			"INVALID_ARGUMENTS_RAW_LIMIT",
			"JSON_SCHEMA_DRAFT_2020_12_URI",
			"LIFTABLE_TO_DESCRIPTION_FIELDS",
			"MAX_DISPATCH_HOLD_PASSES",
			"MAX_EMPTY_COMPLETION_RETRIES",
			"MIN_COMPRESSED_BODY_BYTES",
			"MISTRAL_CONTENT_PARTS_SIGNATURE",
			"NON_STRUCTURAL_SCHEMA_KEYS",
			"NO_STRICT",
			"StreamMarkupHealing",
			"THINKING_LOOP_ERROR_MARKER",
			"ThinkingLoopDetector",
			"ToolCallLoopGuard",
			"UNSUPPORTED_SCHEMA_FIELDS",
			"__resetGlobalProxyFetch",
			"__resetProxyCache",
			"adaptSchemaForStrict",
			"appendRawHttpRequestDumpFor400",
			"appendRetryAfterHint",
			"applyGlyphCodec",
			"areJsonValuesEqual",
			"arkToWireSchema",
			"armPreResponseTimeout",
			"awsSharedFilePaths",
			"boundRawToolArguments",
			"buildAnthropicAuthConfig",
			"buildAnthropicSearchHeaders",
			"buildAnthropicUrl",
			"buildHttp400DumpPayload",
			"captureOpenAIHttpError",
			"chatDispatchModel",
			"clearContextHistoryIndex",
			"clearStreamingPartialJson",
			"connectProxiedSocket",
			"copyCursorExecResolved",
			"copyLeftOutTurns",
			"copyPerCallContextMessage",
			"copyReplyLeftOut",
			"copySchemaWithout",
			"createAbortSourceTracker",
			"createAssistantMessageEventStream",
			"createFetchRequestDebugSession",
			"createHarmonyAuditEvent",
			"createRequestDebugSession",
			"createSdkStreamRequestOptions",
			"decodeFoundationModelsArguments",
			"decodeGlyphText",
			"decodeRequestBodyBytes",
			"dereferenceJsonSchema",
			"detectHarmonyLeak",
			"detectHarmonyLeakInAssistantMessage",
			"deterministicUuid",
			"dispatchWhenOpen",
			"encodeGlyphText",
			"enforceStrictSchema",
			"enter",
			"epochNext",
			"errorMessageText",
			"escapeHarmonyControlTokens",
			"escapeHarmonyControlTokensInJson",
			"exit",
			"extractGoogleValidationUrl",
			"extractHarmonyRemoved",
			"extractProviderRetryHint",
			"extractWebSocketHandshakeHeaders",
			"finalizeErrorDisplayMessage",
			"findStrictToolSchemaViolation",
			"flattenExclusiveRequiredRootUnion",
			"formatGoogleValidationRequiredMessage",
			"formatProviderErrorText",
			"getContextHistoryIndex",
			"getHeadersFromError",
			"getLeftOutTurns",
			"getOpenAIStreamFirstEventTimeoutMs",
			"getOpenAIStreamIdleTimeoutMs",
			"getOpenRouterHeaders",
			"getProxyForProvider",
			"getProxyForUrl",
			"getRetryAfterMsFromHeaders",
			"getShouldRetryFromHeaders",
			"getStreamFirstEventTimeoutMs",
			"getStreamIdleTimeoutMs",
			"getStreamMarkupHealingPattern",
			"getStreamingPartialJson",
			"getTagSelectedUnionBranch",
			"guardReadFollows",
			"guardThinkingLoopStream",
			"hasConfiguredAwsProfile",
			"hasVisibleAssistantContent",
			"holdBeforeDispatch",
			"installGlobalProxyFetch",
			"invalidToolCallArguments",
			"isArkSchema",
			"isCarriedReasoning",
			"isConversationalUser",
			"isCursorExecResolved",
			"isDemotedThinking",
			"isDsmlLeakRecoveryTarget",
			"isForcedToolChoice",
			"isHarmonyDialectModel",
			"isHarmonyLeakMitigationTarget",
			"isJsonObject",
			"isJsonObjectEmpty",
			"isJsonSchemaValueValid",
			"isLocalOrMetadataHost",
			"isOAuthToken",
			"isOpenAIResponsesProgressEvent",
			"isPerCallContextMessage",
			"isReasoningSourceSignature",
			"isReasoningSummaryHeader",
			"isReplyLeftOut",
			"isRequestDebugEnabled",
			"isSyntheticUser",
			"isToolCallIncomplete",
			"isValidJsonSchema",
			"iterateWithIdleTimeout",
			"iterateWithTerminalGrace",
			"jsonSchemaToTypeScript",
			"kCarriedReasoning",
			"kContextHistoryIndex",
			"kConversationalUser",
			"kCursorExecResolved",
			"kDemotedThinking",
			"kLeftOutTurns",
			"kPerCallContextMessage",
			"kReplyLeftOut",
			"kStreamingArgumentsDone",
			"kStreamingBlockIndex",
			"kStreamingBlockKind",
			"kStreamingEnvelopeId",
			"kStreamingLastParseLen",
			"kStreamingPartialJson",
			"kSyntheticUser",
			"kToolCallIncomplete",
			"lastDispatchOrigin",
			"loopGuardLevel",
			"mapToAnthropicToolChoice",
			"mapToOpenAICompletionsToolChoice",
			"mapToOpenAIResponsesToolChoice",
			"markPerCallContextMessage",
			"markReplyLeftOut",
			"markToolCallIncomplete",
			"mergeCompatibleEnumSchemas",
			"mergePropertySchemas",
			"messageAfterLeftOutTurns",
			"normalizeEmptySchemas",
			"normalizeProviderResponse",
			"normalizeSchema",
			"normalizeSchemaForCCA",
			"normalizeSchemaForFactoryDroid",
			"normalizeSchemaForGoogle",
			"normalizeSchemaForMCP",
			"normalizeSchemaForMoonshot",
			"normalizeSchemaForOpenAIResponses",
			"notifyProviderResponse",
			"notifyRawSseEvent",
			"observeWireRequest",
			"once",
			"parseAwsIni",
			"parseBind",
			"parseToolCallArguments",
			"preResponseGuard",
			"presentNarrationAsAnswer",
			"pruneHttpRequestDumps",
			"raceWithSignal",
			"recoverHarmonyToolCall",
			"redactHeaders",
			"refuseUnreadableHold",
			"refusedDispatch",
			"removeDsmlToolMarkupLeak",
			"replayableToolCallArguments",
			"reportDispatch",
			"requestBaseUrl",
			"requestBodyText",
			"resetDispatchOriginsForTesting",
			"resetRequestCompressionForTesting",
			"resolveAnthropicBaseUrlFromEnv",
			"resolveAwsAmbientRegion",
			"resolveAwsProfile",
			"resolveAwsProfileRegion",
			"resolveAwsRegion",
			"resolvePeer",
			"resolveSdkTimeoutMs",
			"rewriteClinePassError",
			"rewriteCopilotError",
			"runChatDispatch",
			"runDispatch",
			"sameOwnFields",
			"sanitizeSchemaForCursor",
			"sanitizeSchemaForGrammar",
			"sanitizeSchemaForOllama",
			"sanitizeSchemaForOpenAIResponses",
			"sanitizeSchemaForStrictMode",
			"schemaDefinesProperty",
			"schemaNeedsDraft202012Upgrade",
			"setContextHistoryIndex",
			"setLeftOutTurns",
			"setStreamingPartialJson",
			"shouldBypassProxy",
			"shouldDumpRejectedRequest",
			"shouldLoadAwsSharedConfig",
			"signalListLabel",
			"spillToDescription",
			"stamp",
			"stripDsmlToolMarkup",
			"stripResidualCombiners",
			"stripSchemaDescriptions",
			"stripSchemaPatterns",
			"stripToolDescriptions",
			"supportsRateLimitRetryControl",
			"toFoundationModelsSchema",
			"toWebSocketHeaders",
			"toWebSocketUrl",
			"toolNamesByWire",
			"toolWireSchema",
			"tryEnforceStrictSchema",
			"upgradeJsonSchemaTo202012",
			"validateJsonSchemaValue",
			"validateSchemaCompatibility",
			"validateStrictSchemaEnforcement",
			"validateToolArguments",
			"validateToolCall",
			"waitForRetry",
			"withProxyInit",
			"withReplaySafeStreamRetry",
			"withThinkingLoopGuard",
			"withoutDispatchHold",
			"withoutDispatchReport",
			"wrapFetchForProxy",
			"wrapFetchForRequestCompression",
			"wrapLeakedThinkingStream",
		],
});
const CORE_NON_SENDS = groups({
	"pi-agent-core's state, types, tool execution, steering, telemetry recorders, tokenizer and pause gate; its loops and senders are CORE_SENDS and CORE_SEND_OVERRIDES":
		[
			"ASIDE_MESSAGE_COMMIT",
			"ASIDE_MESSAGE_DISCARD",
			"AgentBusyError",
			"AgentPauseGate",
			"AgentRunCollector",
			"AppendOnlyContextManager",
			"AppendOnlyLog",
			"DEFAULT_TRACER_NAME",
			"EXECUTE_TOOL_STATUS_ATTR",
			"GenAIAttr",
			"GenAIOperation",
			"INPUT_THINKING_OWNER",
			"LiveSteeringChannel",
			"MESSAGE_FRAMING_TOKENS",
			"MIN_FITTED_OUTPUT_TOKENS",
			"OUTPUT_FIT_HEADWAY_TOKENS",
			"OmpGenAIAggregateAttr",
			"OmpGenAIAttr",
			"OpenAIAttr",
			"ProxyMessageEventStream",
			"RepeatedPerCallMessages",
			"RunRetiredError",
			"SPECULATIVE_STREAM_SESSION",
			"STREAM_INTERRUPTED_AFTER_CONTENT_STOP_DETAIL",
			"SentToolDefinitions",
			"SpeculativeOperationCoordinator",
			"StablePrefix",
			"TERMINAL_TOOL_RESULT_ABORT_REASON",
			"TOOL_INTERRUPT_ABORT_REASON",
			"TOOL_RESULT_ADDITIONAL_CONTEXT",
			"ThinkingLevel",
			"Tokenizer",
			"ToolCallBlockedError",
			"ToolCallDeadline",
			"ToolDeadlineExceededError",
			"abandonToolExecution",
			"abortReasonText",
			"agentPauseGate",
			"aggregateAgentRunCoverage",
			"aggregateAgentRunSummaries",
			"applyInvokeAgentFinish",
			"base64ImageSize",
			"canonicalJson",
			"classifyGatewayResponseCacheStatus",
			"classifyTelemetryAuthKind",
			"createAdditionalContextMessage",
			"createExecutionFingerprint",
			"createSyntheticToolResultMessage",
			"createToolExecution",
			"createToolScopedAbortReason",
			"currentToolExecution",
			"dataUrlImageSize",
			"detectGatewayFromHeaders",
			"emptyAgentRunCoverage",
			"emptyAgentRunSummary",
			"estimateImageTokens",
			"eventOrderOf",
			"executingToolCallId",
			"expireToolExecution",
			"failChatSpan",
			"filterProviderReplayMessages",
			"finishChatSpan",
			"finishExecuteToolSpan",
			"finishInvokeAgentSpan",
			"fireOnRunEnd",
			"fitOutputTokensToContextWindow",
			"holdModelCall",
			"isExecutingToolCall",
			"isLaterEventOrder",
			"isNonBlankContext",
			"isProviderRefusalMessage",
			"isSoftToolRequirement",
			"isSyntheticToolResultMessage",
			"isToolDeadlineMs",
			"joinAdditionalContext",
			"latestToolDeclaration",
			"modelRequestOf",
			"normalizeMessagesForProvider",
			"normalizeSpeculationEffect",
			"normalizeTools",
			"onToolExecutionEnd",
			"reasoningReplayKey",
			"recordHandoff",
			"recordJudgmentTelemetry",
			"recordManualChatTelemetry",
			"recordSkippedTool",
			"recordTelemetryWarning",
			"resolveOwnedDialectFromEnv",
			"resolveTelemetry",
			"resolveToolConcurrency",
			"runInActiveSpan",
			"runInToolCall",
			"runToolExecution",
			"sameToolKeys",
			"setSpanAttribute",
			"startChatSpan",
			"startExecuteToolSpan",
			"startInvokeAgentSpan",
			"steeringQueueState",
			"tokenizerCountingKey",
			"tokenizerEncodingForModel",
			"toolExecutionOnChain",
			"toolKeyForPrefix",
			"toolSpecsFingerprint",
			"trackTelemetryAuthKind",
			"unpairedToolCallTail",
			"validateAgentToolArguments",
			"wireToolsFingerprint",
			"withEventOrder",
			"withModelRequest",
		],
	"compaction/: budgets, cut points, request builders, preserve data, summary messages and pruning; its requests are CORE_SENDS and CORE_SEND_OVERRIDES":
		[
			"AGGRESSIVE_SHAKE_CONFIG",
			"ANTHROPIC_COMPACTION_PRESERVE_KEY",
			"AUTO_HANDOFF_THRESHOLD_FOCUS",
			"COMPACTION_RECOVERY_BAND",
			"CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE",
			"CompactionCancelledError",
			"DEFAULT_COMPACTION_SETTINGS",
			"DEFAULT_PRUNE_CONFIG",
			"DEFAULT_RESERVE_TOKENS",
			"DEFAULT_SHAKE_CONFIG",
			"MAX_SUMMARY_TOKENS",
			"MIN_PRUNE_TOKENS",
			"NativeCompactionError",
			"OPENAI_REMOTE_COMPACTION_PRESERVE_KEY",
			"PrefixToolCallCache",
			"REMOTE_COMPACTION_TIMEOUT_MS",
			"RESCUE_SHAKE_CONFIG",
			"SUMMARIZATION_SYSTEM_PROMPT",
			"SUPERSEDED_NOTICE",
			"SentToolCalls",
			"USELESS_NOTICE",
			"V2_COMPACTION_MAX_RETRIES",
			"V2_COMPACTION_TIMEOUT_MS",
			"V2_RETAINED_MESSAGE_TOKEN_BUDGET",
			"appendAzureApiVersion",
			"applyShakeRegion",
			"applyShakeRegions",
			"assertRemoteCompactionInputFits",
			"blankToolResult",
			"buildAnthropicCompactionInstructions",
			"buildCompactionV2ReplacementHistory",
			"buildCompactionV2Request",
			"buildCompactionV2RequestFromBody",
			"buildOpenAiNativeHistory",
			"calculateContextTokens",
			"calculatePromptTokens",
			"canReplayRemoteCompaction",
			"canReplayRemoteCompactionFrom",
			"collectEntriesForBranchSummary",
			"collectShakeRegions",
			"collectToolCallsById",
			"compactionContextTokens",
			"compactionKeptStart",
			"convertMessageToLlm",
			"countResponsesHistoryTokens",
			"createBranchSummaryMessage",
			"createCompactionSummaryMessage",
			"createCustomMessage",
			"defaultConvertToLlm",
			"effectiveReserveTokens",
			"escapeSummaryBoundaryTags",
			"estimateTranscriptTokens",
			"extractFileOpsFromMessage",
			"findAnthropicCompactionCut",
			"findCutPoint",
			"findReadableCompactionIndex",
			"findRequestUsageAnchor",
			"findTranscriptUsageAnchor",
			"findTurnStartIndex",
			"formatFileOperations",
			"getAnthropicCompactionPayload",
			"getCompactionV2Endpoint",
			"getCompactionV2PreserveData",
			"getLastAssistantUsage",
			"getMessageFromEntry",
			"getPreservedAnthropicCompactionData",
			"getPreservedOpenAiRemoteCompactionData",
			"getReadToolPath",
			"getToolResultMessage",
			"hasContextTokenUsage",
			"incompleteOutputError",
			"invalidateMessageCache",
			"isAlternateFormReadSelector",
			"isArtifactRecoveryToolResult",
			"isEstimateCacheable",
			"isOpenAiRemoteCompactionApi",
			"isProtectedToolResult",
			"isSkillReadToolResult",
			"isTranscriptUsageAnchor",
			"isTurnStartEntry",
			"messageEstimateVersion",
			"prepareBranchEntries",
			"prepareCompaction",
			"promptBudgetTokens",
			"promptTokensOmitOutput",
			"pruneSupersededToolResults",
			"pruneToolOutputs",
			"readToolSupersedeKey",
			"registerMessageCacheInvalidator",
			"remoteCompactionBindsReaders",
			"remoteCompactionPolicyModel",
			"remotePreserveReusable",
			"renderBranchSummaryContext",
			"renderCompactionSummaryContext",
			"renderHandoffPrompt",
			"renderHandoffSummaryContext",
			"resolveAzureOpenAiBaseUrl",
			"resolveBoundaryIndex",
			"resolveBudgetReserveTokens",
			"resolveCompactionV2RetainedMessageBudget",
			"resolveThresholdTokens",
			"serializeConversation",
			"serializeConversationForSummary",
			"shouldCompact",
			"shouldUseAnthropicNativeCompaction",
			"shouldUseCompactionV2Streaming",
			"shouldUseOpenAiRemoteCompaction",
			"shouldUseProviderNativeCompaction",
			"splitReadSelector",
			"storeCompactionV2PreserveData",
			"stripReadSelector",
			"trimRemoteCompactionInputToContextWindow",
			"truncateToolResultForSummary",
			"withAnthropicCompactionPreserveData",
			"withOpenAiRemoteCompactionPreserveData",
			"withoutConfigurationUpdates",
			"wrapFileMention",
		],
});

/** pi-agent-core's exports that send with `streamSimple`/`completeSimple` or their own fetch, with no override. */
const CORE_SENDS = new Set([
	"agentLoop",
	"agentLoopContinue",
	"agentLoopDetailed",
	"agentLoopContinueDetailed",
	"streamProxy",
	"generateHandoff",
	"generateSummary",
	"prepareBedrockCompactionRequest",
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

/** `{ reason: [names] }` as a map of name to reason; a name in two groups is a mistake in this file. */
function groups(byReason) {
	const map = new Map();
	for (const [reason, names] of Object.entries(byReason)) {
		for (const name of names) {
			if (map.has(name)) throw new Error(`omp/provider-send: \`${name}\` is classified twice`);
			map.set(name, reason);
		}
	}
	return map;
}

/**
 * How pi-ai or pi-agent-core classifies its export `name` declared in `file`: `send`, `override` (an override sender),
 * `none`, or `unclassified`; undefined for a file of neither.
 */
export function classifyExport(file, name) {
	if (file.startsWith(PI_AI)) {
		const module = file.slice(PI_AI.length);
		if (PI_AI_SEND_MODULES.test(module)) return PI_AI_HELPERS.has(name) ? "none" : "send";
		if (name === "default") return PI_AI_DEFAULT_EXPORTS.test(module) ? "none" : "unclassified";
		if (PI_AI_SENDS.has(name)) return "send";
		if (PI_AI_NON_SENDS.has(name)) return "none";
		return "unclassified";
	}
	if (file.startsWith(CORE)) {
		if (Object.hasOwn(CORE_SEND_OVERRIDES, name)) return "override";
		if (CORE_SENDS.has(name)) return "send";
		if (CORE_NON_SENDS.has(name)) return "none";
		return "unclassified";
	}
	return undefined;
}

/** `packages/<name>` of a repository path. */
function packageOf(file) {
	return /^packages\/[^/]+/.exec(file)?.[0];
}

/** Whether the rule reads imports in `file`: a source file of a package but pi-ai. */
function inScope(file) {
	return /^packages\/[^/]+\/src\//.test(file) && !file.startsWith(PI_AI);
}

// --- what a module exports, for an importer ----------------------------------------------------------------------

const models = new Map();

/** The send model of the tree at `root`: what each import of each package reaches. Cached per root. */
export function sendModel(root) {
	let model = models.get(root);
	if (!model) {
		model = createSendModel(root);
		models.set(root, model);
	}
	return model;
}

function createSendModel(root) {
	const graph = moduleGraph(root);
	const wrapperCache = new Map();
	const wrapping = new Set();

	/**
	 * What the declaration `origin` (from `graph.origin`) is for an importer in package `importer`: undefined (no
	 * send), or `{ kind, file, name, via }` with `kind` `send`, `override` or `unclassified`, and `via` the wrapper
	 * module of another package that makes it a send.
	 */
	function originSend(importer, origin) {
		if (!origin) return undefined;
		if (origin.namespace !== undefined) return moduleSend(importer, origin.namespace);
		if (origin.file === undefined) return undefined;
		if (packageOf(origin.file) === importer) return undefined;
		const kind = classifyExport(origin.file, origin.name);
		if (kind !== undefined) return kind === "none" ? undefined : { kind, file: origin.file, name: origin.name };
		const entry = SEND_MODULES[origin.file];
		if (entry?.gate) return undefined;
		if (entry?.nonSends && Object.hasOwn(entry.nonSends, origin.name)) return undefined;
		const via = wraps(origin.file);
		return via ? { kind: "send", file: origin.file, name: origin.name, via } : undefined;
	}

	/** The first send `file` exports for `importer`, or undefined when it exports none. */
	function moduleSend(importer, file) {
		for (const name of graph.exportNames(file)) {
			const found = originSend(importer, graph.origin(file, name));
			if (found && found.kind !== "override") return found;
		}
		return undefined;
	}

	/** What `name` imported from `specifier` by `from` is; `name` `*` for the whole module. */
	function importSend(from, specifier, name) {
		const target = graph.resolve(from, specifier);
		if (!target.file) return undefined;
		const importer = packageOf(from);
		if (name === "*") return moduleSend(importer, target.file);
		return originSend(importer, graph.origin(target.file, name));
	}

	/**
	 * The send a module outside pi-ai and pi-agent-core imports, so that its exports wrap it: `{ file, name }` of the
	 * send, or undefined. Read from the module's own imports, in its own package's terms.
	 */
	function wraps(file) {
		if (wrapperCache.has(file)) return wrapperCache.get(file);
		if (wrapping.has(file)) return undefined;
		wrapping.add(file);
		let found;
		const parsed = graph.module(file);
		for (const binding of parsed.imports.values()) {
			const send = importSend(file, binding.source, binding.imported);
			if (send && send.kind !== "override") {
				found = { file: send.file, name: send.name };
				break;
			}
		}
		if (!found) {
			for (const source of parsed.dynamic) {
				const send = importSend(file, source, "*");
				if (send) {
					found = { file: send.file, name: send.name };
					break;
				}
			}
		}
		wrapping.delete(file);
		if (found || wrapping.size === 0) wrapperCache.set(file, found);
		return found;
	}

	return { graph, originSend, moduleSend, importSend, wraps };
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

// --- the rule ----------------------------------------------------------------------------------------------------

const CODING_AGENT_ADVICE =
	"Send it through that module's send functions with a ticket: the session's request builder for a request that carries conversation text, `noConversation(\"<key>\")` with a NO_CONVERSATION_REQUESTS entry for one that carries none.";
const PACKAGE_ADVICE =
	"Send through one of the package's send modules, or name this file in SEND_MODULES (scripts/oxlint/rules/provider-send.mjs) with the reason it may send.";

/** What a found send is, for a message: its declaration, and the wrapper or classification that makes it a send. */
function describe(send) {
	const declared = `\`${send.name}\` of ${send.file}`;
	if (send.kind === "unclassified")
		return `${declared}, which provider-send classifies neither as a send nor as a non-send`;
	if (send.via) return `${declared}, which imports \`${send.via.name}\` of ${send.via.file}`;
	return declared;
}

export default {
	meta: {
		type: "problem",
		docs: {
			description:
				"Every model request of the packages' sources leaves through a send module (coding-agent's through session/provider-send.ts), each no-conversation ticket names its use in the census, and every value export of pi-ai and pi-agent-core is classified as a send or a non-send.",
		},
		messages: {
			entry: "`{{name}}` from `{{source}}` puts a request on a provider's wire ({{what}}) outside {{where}}. {{advice}}",
			unresolved:
				"{{form}} of `{{source}}`: the provider-send rule cannot tell which names it uses, and the module exports a send ({{what}}). Import the names it uses by name, or send through {{where}}.",
			override:
				"`{{name}}` without an explicit `{{keys}}` sends through pi-ai's default transport, outside packages/coding-agent/src/session/provider-send.ts. Pass `{{keys}}` from that module's sender (the session's, or a `noConversation` ticket's) in an object literal the rule can read.",
			coreValue:
				"`{{name}}` from `{{source}}` is used as a value here ({{use}}); the provider-send rule cannot follow it to the call that sends. Call it directly with its send override, or send through packages/coding-agent/src/session/provider-send.ts.",
			starExport:
				"`export *` of `{{source}}` re-exports sends this file does not shadow with its own export: `{{names}}`. Export each from this file, built on {{where}}, or export the names it needs by name.",
			unclassified:
				"`{{name}}` is a value export of {{file}} that provider-send classifies neither as a send nor as a non-send, so every import of it outside a send module is reported as a send. Add it to {{lists}} in scripts/oxlint/rules/provider-send.mjs, with the reason when it sends nothing.",
			staleSendModule:
				"{{file}} is in SEND_MODULES (scripts/oxlint/rules/provider-send.mjs), but it imports no send. Remove its entry.",
			staleNonSend:
				"SEND_MODULES names `{{name}}` a non-send export of {{file}}, but the file does not export it. Remove the name.",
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
		const declaring = file.startsWith(PI_AI) || file.startsWith(CORE);
		const linting = inScope(file);
		if (!declaring && !linting) return {};
		const root = context.settings?.omp?.root ?? REPOSITORY;
		const model = sendModel(root);
		const entry = linting ? SEND_MODULES[file] : undefined;
		const allowed = entry !== undefined;
		const tickets = file.startsWith(CODING_AGENT);
		const where = tickets ? SEND_POINT : `the send modules of ${packageOf(file)}`;
		const advice = tickets ? CODING_AGENT_ADVICE : PACKAGE_ADVICE;
		/** Whether this file imports a send (a send module that imports none is a stale entry). */
		let importsSend = false;
		/** Local binding name -> { name, source } of pi-agent-core's override senders. */
		const coreBindings = new Map();
		/** Local names bound to `noConversation`. */
		const ticketBindings = new Set(tickets ? ["noConversation"] : []);
		const usedKeys = new Set();
		/** Per name, the object literal of each `const name = {` in this file. */
		const objectConsts = new Map();
		/** This file's `export *` declarations, every name it exports itself, and every name it imports. */
		const stars = [];
		const localExports = new Set();
		const importedNames = new Set();
		/** This file's own value exports: `{ node, name, local }` (`local` undefined for a declaration). */
		const declared = [];

		const report = (node, messageId, data) => context.report({ node, messageId, data });

		/**
		 * Check `name` imported or re-exported from `specifier` at `node`: report a send, bind an override sender to
		 * `local`. Returns the send found, if any.
		 */
		function checkName(node, specifier, name, local, form) {
			if (!linting) return undefined;
			const send = model.importSend(file, specifier, name);
			if (!send) return undefined;
			importsSend = true;
			if (send.kind === "override") {
				if (local !== undefined) coreBindings.set(local, { name: send.name, source: specifier });
				if (!allowed && form !== undefined)
					report(node, "coreValue", { name: send.name, source: specifier, use: form });
				return send;
			}
			if (!allowed) report(node, "entry", { name, source: specifier, what: describe(send), where, advice });
			return send;
		}

		/** A form whose names the rule cannot read: reported when the module exports a send, but in a send module. */
		function checkWhole(node, specifier, form) {
			if (!linting) return;
			const send = model.importSend(file, specifier, "*");
			if (!send) return;
			importsSend = true;
			if (!allowed) report(node, "unresolved", { form, source: specifier, what: describe(send), where });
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
				checkName(target.member, specifier, target.member.name, undefined, form);
				return;
			}
			const names = target?.pattern ? patternNames(target.pattern) : undefined;
			if (!names) {
				checkWhole(node, specifier, form);
				return;
			}
			for (const { node: property, name, local } of names) {
				checkName(property, specifier, name, undefined, form);
				if (tickets && name === "noConversation" && local) ticketBindings.add(local);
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

		/** The binding names a declaration pattern holds. */
		function bindingNames(pattern, out = []) {
			if (!pattern) return out;
			if (pattern.type === "Identifier") out.push(pattern.name);
			else if (pattern.type === "ObjectPattern") {
				for (const property of pattern.properties)
					bindingNames(property.type === "RestElement" ? property.argument : property.value, out);
			} else if (pattern.type === "ArrayPattern") {
				for (const element of pattern.elements) bindingNames(element, out);
			} else if (pattern.type === "AssignmentPattern") bindingNames(pattern.left, out);
			else if (pattern.type === "RestElement") bindingNames(pattern.argument, out);
			return out;
		}

		/** The value names an `export <declaration>` declares, with the node to report each at. */
		function declarationNames(declaration) {
			if (!declaration || declaration.declare) return [];
			switch (declaration.type) {
				case "FunctionDeclaration":
				case "ClassDeclaration":
				case "TSEnumDeclaration":
					return declaration.id ? [{ node: declaration.id, name: declaration.id.name }] : [];
				case "TSModuleDeclaration":
					return declaration.id?.type === "Identifier"
						? [{ node: declaration.id, name: declaration.id.name }]
						: [];
				case "VariableDeclaration":
					return declaration.declarations.flatMap(declarator =>
						bindingNames(declarator.id).map(name => ({ node: declarator.id, name })),
					);
				default:
					return [];
			}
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
				for (const item of node.specifiers) importedNames.add(item.local.name);
				if (node.importKind === "type") return;
				const specifier = node.source.value;
				for (const item of node.specifiers) {
					if (item.type === "ImportSpecifier") {
						if (item.importKind === "type") continue;
						const imported = propertyName(item.imported);
						if (tickets && imported === "noConversation") ticketBindings.add(item.local.name);
						checkName(item, specifier, imported, item.local.name);
					} else if (item.type === "ImportNamespaceSpecifier") {
						checkWhole(item, specifier, `A namespace import \`* as ${item.local.name}\``);
					} else {
						const target = model.graph.resolve(file, specifier);
						if (target.file && model.graph.exportNames(target.file).has("default")) {
							checkName(item, specifier, "default", item.local.name);
						} else {
							checkWhole(item, specifier, `A default import \`${item.local.name}\``);
						}
					}
				}
			},
			ExportNamedDeclaration(node) {
				for (const item of node.specifiers) localExports.add(propertyName(item.exported));
				for (const { name } of declarationNames(node.declaration)) localExports.add(name);
				if (node.exportKind === "type") return;
				if (!node.source) {
					for (const { node: at, name } of declarationNames(node.declaration)) declared.push({ node: at, name });
					for (const item of node.specifiers) {
						if (item.exportKind === "type") continue;
						declared.push({ node: item, name: propertyName(item.exported), local: propertyName(item.local) });
					}
					return;
				}
				for (const item of node.specifiers) {
					if (item.exportKind === "type") continue;
					checkName(item, node.source.value, propertyName(item.local), undefined, "a re-export");
				}
			},
			ExportDefaultDeclaration(node) {
				localExports.add("default");
				declared.push({ node, name: "default" });
			},
			ExportAllDeclaration(node) {
				if (node.exportKind === "type") return;
				if (node.exported) checkWhole(node, node.source.value, "`export * as`");
				else stars.push(node);
			},
			ImportExpression(node) {
				const source = stringValue(node.source);
				if (source !== undefined) checkDynamic(node, source, "`import()`");
			},
			TSImportEqualsDeclaration(node) {
				const reference = node.moduleReference;
				if (node.importKind === "type" || reference.type !== "TSExternalModuleReference") return;
				importedNames.add(node.id.name);
				const source = stringValue(reference.expression);
				if (source !== undefined) checkWhole(node, source, `\`import ${node.id.name} = require()\``);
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
					const source = stringValue(node.arguments[0]);
					if (source !== undefined) checkDynamic(node, source, "`require()`");
					return;
				}
				if (tickets && callee.type === "Identifier" && ticketBindings.has(callee.name)) {
					checkTicket(node);
					return;
				}
				if (
					tickets &&
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.property.name === "noConversation"
				) {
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
				if (parent.type === "ExportSpecifier" && file === SEND_POINT) return;
				report(node, "ticketValue");
			},
			"Program:exit"() {
				if (linting) {
					for (const star of stars) {
						const specifier = star.source.value;
						const target = model.graph.resolve(file, specifier);
						if (!target.file) continue;
						const sends = [];
						for (const name of model.graph.exportNames(target.file)) {
							if (name === "default" || localExports.has(name)) continue;
							const send = model.importSend(file, specifier, name);
							if (!send || send.kind === "override") continue;
							importsSend = true;
							if (!allowed) sends.push(name);
						}
						if (sends.length > 0)
							report(star, "starExport", { source: specifier, names: sends.sort().join("`, `"), where });
					}
				}
				if (declaring) {
					for (const { node, name, local } of declared) {
						if (local !== undefined && importedNames.has(local)) continue;
						if (classifyExport(file, name) !== "unclassified") continue;
						const lists = file.startsWith(PI_AI)
							? "PI_AI_SENDS or PI_AI_NON_SENDS (PI_AI_HELPERS under providers/)"
							: "CORE_SENDS, CORE_SEND_OVERRIDES or CORE_NON_SENDS";
						report(node, "unclassified", { name, file, lists });
					}
				}
				if (allowed && !importsSend) {
					context.report({ loc: { line: 1, column: 0 }, messageId: "staleSendModule", data: { file } });
				}
				if (entry?.nonSends) {
					const exported = model.graph.exportNames(file);
					for (const name of Object.keys(entry.nonSends)) {
						if (!exported.has(name)) {
							context.report({ loc: { line: 1, column: 0 }, messageId: "staleNonSend", data: { name, file } });
						}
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
					if (!owner.startsWith(CODING_AGENT) || !existsSync(path.join(root, owner))) {
						context.report({ loc: { line: 1, column: 0 }, messageId: "censusFile", data: { key, file: owner } });
					}
				}
			},
		};
	},
};
