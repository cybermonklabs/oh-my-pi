import { beforeAll, describe, expect, it } from "bun:test";
import { type ErrorSite, findErrorSites } from "../scripts/error-code-census";

/**
 * A partial guard: each site `scripts/error-code-census.ts` sees reading a provider error's code out of a response
 * body or a stream frame takes it through the shared body reader (`responseFailure`, `responseErrorCode`,
 * `responseErrorDetail`), so a refusal's structured code reaches the classifiers. It sees a direct read of `error`
 * or `code` from untyped data or from a value cast in the same expression, and fails on such a site that does not
 * call the reader. It does not see every read: destructuring, a read from a schema-decoded object, a reader call whose
 * result is discarded, a variable cast (as `OpenAIHttpError.parseEnvelope` at `src/error/classes.ts:53` had, now
 * reading through `responseErrorCode`) and `in`-narrowing (as `readConnectTrailerError` at
 * `src/providers/devin.ts:1031` has, for a Connect protocol code) escape it; the script's header lists them.
 *
 * A site that reads an `error` or `code` member which is no provider body's error code is listed below with its
 * reason. An entry that is no longer a site fails too, so the list never outlives its code.
 */
const NOT_A_BODY_CODE: Readonly<Record<string, string>> = {
	"packages/agent/src/agent-loop.ts#snapshotComputerSafetyChecks":
		"a computer-use action's safety checks (model output the loop copies), not a failure",
	"packages/ai/src/auth-broker/client.ts#isBrokerNoRouteBody":
		'the auth broker\'s own unknown-route answer (`{"error":"No route: …"}`), not a model response',
	"packages/ai/src/error/flags.ts#anthropicModelNotFoundId":
		"Anthropic's 404 `not_found_error` body: reads the missing model's id from its message, takes no code",
	"packages/ai/src/error/rate-limit.ts#isCreditBalanceTooLow": "reads a billing message's text; takes no code",
	"packages/ai/src/providers/connect-error-detail.ts#formatConnectEndStreamError":
		"Cursor's Connect end-stream: `code` is a gRPC status name, shown in a debug line",
	"packages/ai/src/providers/cursor.ts#classifyConnectError":
		"Cursor's Connect end-stream: `code` is a gRPC status name; Cursor's own error rides as a structured detail whose name is the code (classifyCursorStructuredError)",
	"packages/ai/src/providers/cursor.ts#parseConnectEndStream": "Cursor's Connect end-stream envelope, as above",
	"packages/ai/src/providers/responses-websocket-connection.ts#connect><anonymous>":
		"a WebSocket ErrorEvent's `error`, an Error, not a frame",
	"packages/ai/src/utils/request-debug.ts#isFileExistsError": "a file-system errno, not a provider body",
	"packages/coding-agent/src/web/search/providers/zai.ts#readJsonRpcPayload":
		"Z.AI's search API reports a numeric code used as the error's status (a direct API error's `code`, a JSON-RPC error's `error.code`), never a string refusal code",
};

describe("the census of sites that read a provider error out of a body or frame", () => {
	let sites: ErrorSite[] = [];
	let ids = new Set<string>();
	// Reading the source with type information takes tens of seconds on a loaded machine.
	beforeAll(() => {
		sites = findErrorSites();
		ids = new Set(sites.map(site => site.id));
	}, 300_000);

	// The census reads the source it claims to: an empty or tiny result means it could not see the code. One known site
	// from each root that has one (Mnemopi's sources read no `error` or `code` member).
	it("finds the sites it is meant to see", () => {
		expect(sites.length).toBeGreaterThanOrEqual(10);
		for (const id of [
			"packages/ai/src/providers/openai-shared.ts#throwOpenAIResponsesEventError",
			"packages/ai/src/providers/openai-completions.ts#createOpenAICompletionsStreamError",
			"packages/agent/src/compaction/compaction-v2-streaming.ts#compactionV2Failure",
			"packages/coding-agent/src/web/search/providers/codex.ts#extractCodexSseError",
		]) {
			expect({ id, found: ids.has(id) }).toEqual({ id, found: true });
		}
	});

	it("holds every site to the shared body reader", () => {
		const misses = sites.filter(site => !site.readsCode && !Object.hasOwn(NOT_A_BODY_CODE, site.id));
		expect(misses.map(site => `${site.id} (line ${site.line}; reads ${site.members.join(", ")})`)).toEqual([]);
	});

	it("lists only sites that still exist", () => {
		expect(Object.keys(NOT_A_BODY_CODE).filter(id => !ids.has(id))).toEqual([]);
	});
});
