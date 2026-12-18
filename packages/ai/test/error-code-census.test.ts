import { beforeAll, describe, expect, it } from "bun:test";
import { type ErrorSite, findErrorSites } from "../scripts/error-code-census";

/**
 * Every site that reads a provider error out of a response body or a stream frame takes the failure's code through
 * the shared body reader (`responseFailure`, `responseErrorCode`, `responseErrorDetail`), so a refusal's structured
 * code reaches the classifiers whatever shape the body or frame has. `scripts/error-code-census.ts` finds the sites
 * by reading the source; a new site that reads the code its own way fails here.
 *
 * A site that reads an `error` or `code` member which is no provider body's error code is listed below with its
 * reason. An entry that is no longer a site fails too, so the list never outlives its code.
 */
const NOT_A_BODY_CODE: Readonly<Record<string, string>> = {
	"packages/agent/src/agent-loop.ts#snapshotComputerSafetyChecks":
		"a computer-use action's safety checks (model output the loop copies), not a failure",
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
		"a JSON-RPC protocol error's numeric code (Z.ai's MCP search), not a provider body code",
	"packages/mnemopi/src/dr/recovery.ts#hasErrorCode": "a file-system errno during a backup, not a provider body",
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
	// from each root it covers.
	it("finds the sites it is meant to see", () => {
		expect(sites.length).toBeGreaterThanOrEqual(10);
		for (const id of [
			"packages/ai/src/providers/openai-shared.ts#throwOpenAIResponsesEventError",
			"packages/ai/src/providers/openai-completions.ts#createOpenAICompletionsStreamError",
			"packages/agent/src/compaction/compaction-v2-streaming.ts#compactionV2Failure",
			"packages/mnemopi/src/dr/recovery.ts#hasErrorCode",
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
