import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	activeRefusalScope,
	installRefusalGuard,
	isProviderCyberPolicyRefusal,
	newRefusalScope,
	refusalFilteredCandidates,
	refusalSkipsRoute,
	runInRefusalScope,
} from "@oh-my-pi/pi-coding-agent/session/refusal-scope";

// Rule 1: a scope opens only at an operation's entry point, and an entry point always opens a fresh one, whatever
// is active where it starts. A helper inside an operation opens none: it reads its caller's scope.
describe("refusal scope entry points", () => {
	let release: () => void;
	beforeEach(() => {
		registerMockApi("test/refusal-scope-entry");
		release = installRefusalGuard();
	});
	afterEach(() => {
		release();
		unregisterCustomApis("test/refusal-scope-entry");
	});
	const entryModel = (id: string, provider: string, answer: MockResponse) =>
		createMockModel({ provider, id, handler: answer });
	const refusal: MockResponse = { stopReason: "error", errorMessage: "cyber_policy: flagged for cybersecurity risk" };

	it("an entry point started inside another's armed scope gets a fresh scope: the outer arm skips none of its sends", async () => {
		const innerSend = entryModel("gpt-5.6-sol", "openai-codex", { content: ["inner answer"] });
		await runInRefusalScope(async () => {
			await streamSimple(entryModel("gpt-5.5", "openai", refusal), { messages: [] }).result();
			await runInRefusalScope(() => streamSimple(innerSend, { messages: [] }).result());
		});
		expect(innerSend.calls).toHaveLength(1);
	});

	it("an entry point's refusal does not arm the scope it started inside", async () => {
		const outer = newRefusalScope();
		const outerAfter = entryModel("gpt-5.6-sol", "openai-codex", { content: ["outer answer"] });
		await runInRefusalScope(async () => {
			await runInRefusalScope(() =>
				streamSimple(entryModel("gpt-5.5", "openai", refusal), { messages: [] }).result(),
			);
			await streamSimple(outerAfter, { messages: [] }).result();
		}, outer);
		expect(outer.openAiFamilyRefused).toBe(false);
		expect(outerAfter.calls).toHaveLength(1);
	});

	it("a helper called inside an operation reads its caller's scope", async () => {
		const outer = newRefusalScope();
		const helper = async () => activeRefusalScope();
		const seen = await runInRefusalScope(() => helper(), outer);
		expect(seen).toBe(outer);
	});
});

// Rule 2: a candidate walk never meets the send-time guard: the shared filter drops the candidates the active
// scope skips, checked at each step, so a refusal mid-walk drops the later OpenAI and unknown-family ones.
describe("refusal-filtered candidates", () => {
	const openai = createMockModel({ provider: "openai", id: "gpt-5.5" });
	const codex = createMockModel({ provider: "openai-codex", id: "gpt-5.6-sol" });
	const unknown = createMockModel({ provider: "gw", id: "sol-review" });
	const claude = createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5" });

	it("passes every candidate while the scope is not armed, and drops the skipped families once it is", () => {
		const scope = newRefusalScope();
		const walked: string[] = [];
		for (const candidate of refusalFilteredCandidates([openai, codex, unknown, claude], model => model, scope)) {
			walked.push(candidate.id);
			// The first send is refused: every later OpenAI or unknown-family candidate is dropped before it is tried.
			scope.openAiFamilyRefused = true;
		}
		expect(walked).toEqual(["gpt-5.5", "claude-sonnet-4-5"]);
	});

	it("reads the active scope when none is given", async () => {
		const scope = newRefusalScope();
		scope.openAiFamilyRefused = true;
		const walked = await runInRefusalScope(
			async () => [...refusalFilteredCandidates([openai, claude], model => model)].map(model => model.id),
			scope,
		);
		expect(walked).toEqual(["claude-sonnet-4-5"]);
	});

	// Web search engines (kind "search") and on-device models (api "local-inference") are of a family the catalog
	// cannot tell, but never reach OpenAI: a walk keeps them after a refusal (web search, memory, judgment walks).
	it("keeps web search engines and on-device models after a refusal, and still drops OpenAI and a gateway alias", () => {
		const engines = (["exa", "firecrawl", "searxng", "duckduckgo"] as const).map(id => getBundledModel("web", id));
		const onDevice = (["lfm2.5-350m", "falcon-h1-90m"] as const).map(id => getBundledModel("local", id));
		const kept = [...engines, ...onDevice];
		for (const candidate of kept) {
			if (!candidate) throw new Error("Expected the bundled search and local models");
			expect(candidate.identity.class).toBe("unknown");
			expect(refusalSkipsRoute(candidate)).toBe(false);
		}
		const alias = createMockModel({ provider: "gw", id: "sol-review" });
		expect(alias.identity.class).toBe("unknown");
		const scope = newRefusalScope();
		scope.openAiFamilyRefused = true;
		const walked = [...refusalFilteredCandidates([openai, alias, ...kept], model => model!, scope)].map(
			model => model!.id,
		);
		expect(walked).toEqual(kept.map(model => model!.id));
	});
});
/**
 * The refusal guard and `runInRefusalScope` are the one mechanism every operation's candidate loop shares (the
 * agent turn, title, memory, judgment, eval bridge, search, compaction, advisor): a `cyber_policy` refusal
 * inside one operation skips its remaining OpenAI and unknown-family sends, and nothing crosses to another
 * operation. Synthetic refusals only.
 */
const MOCK_API_SOURCE = "test/refusal-scope";
const CYBER_POLICY: MockResponse = {
	stopReason: "error",
	errorMessage: "cyber_policy: This content was flagged for possible cybersecurity risk.",
};
const OVERLOADED: MockResponse = { stopReason: "error", errorMessage: "503 Service Unavailable" };
const CONTEXT = { messages: [{ role: "user" as const, content: "review", timestamp: 0 }] };

let releaseGuard: () => void;
beforeEach(() => {
	registerMockApi(MOCK_API_SOURCE);
	releaseGuard = installRefusalGuard();
});
afterEach(() => {
	releaseGuard();
	unregisterCustomApis(MOCK_API_SOURCE);
});

function model(provider: string, id: string, expectedClass: string, answer: MockResponse): MockModel {
	const mock = createMockModel({ provider, id, handler: answer });
	expect(mock.identity.class).toBe(expectedClass);
	return mock;
}

const send = (mock: MockModel) => streamSimple(mock, CONTEXT).result();

describe("refusal scope", () => {
	it("skips a route of the OpenAI and unknown families, and keeps a known other family", () => {
		expect(refusalSkipsRoute(createMockModel({ provider: "openai", id: "gpt-5.5" }))).toBe(true);
		expect(refusalSkipsRoute(createMockModel({ provider: "gw", id: "sol-review" }))).toBe(true);
		expect(refusalSkipsRoute(createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5" }))).toBe(false);
	});

	it("refuses a second OpenAI and an unknown send after a cyber_policy refusal, without running their handlers", async () => {
		const openaiA = model("openai", "gpt-5.5", "openai", CYBER_POLICY);
		const openaiB = model("openai-codex", "gpt-5.6-sol", "openai", { content: ["should not run"] });
		const unknown = model("gw", "sol-review", "unknown", { content: ["should not run either"] });
		await runInRefusalScope(async () => {
			expect((await send(openaiA)).errorMessage).toContain("cyber_policy");
			const second = await send(openaiB);
			expect(second.stopReason).toBe("error");
			expect(second.errorMessage).toContain("cyber_policy");
			expect((await send(unknown)).stopReason).toBe("error");
		});
		expect(openaiA.calls).toHaveLength(1);
		expect(openaiB.calls).toHaveLength(0);
		expect(unknown.calls).toHaveLength(0);
	});

	it("lets a known other family through after an OpenAI cyber_policy refusal", async () => {
		const openaiA = model("openai", "gpt-5.5", "openai", CYBER_POLICY);
		const claude = model("anthropic", "claude-sonnet-4-5", "anthropic", { content: ["answered"] });
		await runInRefusalScope(async () => {
			await send(openaiA);
			expect((await send(claude)).stopReason).toBe("stop");
		});
		expect(claude.calls).toHaveLength(1);
	});

	it("does not arm on an ordinary error: a later OpenAI send still runs", async () => {
		const openaiA = model("openai", "gpt-5.5", "openai", OVERLOADED);
		const openaiB = model("openai-codex", "gpt-5.6-sol", "openai", { content: ["answered"] });
		await runInRefusalScope(async () => {
			await send(openaiA);
			expect((await send(openaiB)).stopReason).toBe("stop");
		});
		expect(openaiB.calls).toHaveLength(1);
	});

	it("does not carry a refusal across operations: a fresh scope reaches OpenAI again", async () => {
		await runInRefusalScope(() => send(model("openai", "gpt-5.5", "openai", CYBER_POLICY)));
		const next = model("openai", "gpt-5.5", "openai", { content: ["answered"] });
		await runInRefusalScope(async () => expect((await send(next)).stopReason).toBe("stop"));
		expect(next.calls).toHaveLength(1);
	});

	it("keeps sibling operations independent", async () => {
		const refused = newRefusalScope();
		const sibling = newRefusalScope();
		await runInRefusalScope(() => send(model("openai", "gpt-5.5", "openai", CYBER_POLICY)), refused);
		const siblingModel = model("openai-codex", "gpt-5.6-sol", "openai", { content: ["sibling answered"] });
		await runInRefusalScope(async () => expect((await send(siblingModel)).stopReason).toBe("stop"), sibling);
		expect(siblingModel.calls).toHaveLength(1);
	});

	it("does not skip any family outside every operation", async () => {
		await runInRefusalScope(() => send(model("openai", "gpt-5.5", "openai", CYBER_POLICY)));
		const outside = model("openai-codex", "gpt-5.6-sol", "openai", { content: ["answered"] });
		expect((await send(outside)).stopReason).toBe("stop");
		expect(outside.calls).toHaveLength(1);
	});

	it("does not arm on a non-OpenAI model's error that mentions cyber_policy", async () => {
		const claude = model("anthropic", "claude-sonnet-4-5", "anthropic", CYBER_POLICY);
		const openai = model("openai", "gpt-5.5", "openai", { content: ["answered"] });
		await runInRefusalScope(async () => {
			await send(claude);
			expect((await send(openai)).stopReason).toBe("stop");
		});
		expect(openai.calls).toHaveLength(1);
	});

	it("does not count a plain-object wrapper around the guard's own skip as OpenAI's refusal", async () => {
		const scope = newRefusalScope();
		await runInRefusalScope(() => send(model("openai", "gpt-5.5", "openai", CYBER_POLICY)), scope);
		const skipped = await runInRefusalScope(
			() => send(model("openai-codex", "gpt-5.6-sol", "openai", { content: ["skipped"] })),
			scope,
		);
		const wrapped = { message: "request failed", cause: { errorMessage: skipped.errorMessage } };
		expect(isProviderCyberPolicyRefusal(wrapped)).toBe(false);
	});
	// A timer-fired or background task (the cache warmer, auto-learn) is an entry point: its fresh scope neither
	// inherits the armed scope it was scheduled from nor arms it.
	it("an entry point started inside an armed scope reaches OpenAI", async () => {
		const warm = model("openai-codex", "gpt-5.6-sol", "openai", { content: ["warmed"] });
		const ambient = newRefusalScope();
		await runInRefusalScope(async () => {
			await send(model("openai", "gpt-4o", "openai", CYBER_POLICY));
			await runInRefusalScope(() => send(warm));
		}, ambient);
		expect(ambient.openAiFamilyRefused).toBe(true);
		expect(warm.calls).toHaveLength(1);
	});
});
