import { describe, expect, it } from "bun:test";
import { NativeCompactionError } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { ModelCallRefusedError } from "@oh-my-pi/pi-ai/model-call-guard";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { RefusalWalk, refusalSkipsRoute } from "@oh-my-pi/pi-coding-agent/session/refusal-walk";

/**
 * A `cyber_policy` refusal ends the one request it was sent for, and that request's own candidate walk skips the
 * other OpenAI and unknown-family candidates. The walk's state is the walk's own object: nothing is kept for any
 * other request. Synthetic refusals only.
 */
const openai = createMockModel({ provider: "openai", id: "gpt-5.5" });
const codex = createMockModel({ provider: "openai-codex", id: "gpt-5.6-sol" });
const alias = createMockModel({ provider: "gw", id: "sol-review" });
const claude = createMockModel({ provider: "anthropic", id: "claude-sonnet-4-5" });

const REFUSAL = new Error("400 cyber_policy: This content was flagged for possible cybersecurity risk.");
const OVERLOADED = new Error("503 Service Unavailable");

function failedMessage(errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: 0,
	};
}

describe("refusalSkipsRoute", () => {
	it("skips a route of the OpenAI and unknown families, and keeps a known other family", () => {
		expect(refusalSkipsRoute(openai)).toBe(true);
		expect(refusalSkipsRoute(codex)).toBe(true);
		expect(refusalSkipsRoute(alias)).toBe(true);
		expect(refusalSkipsRoute(claude)).toBe(false);
	});

	// Web search engines (kind "search") and on-device models (api "local-inference") are of a family the catalog
	// cannot tell, but never reach OpenAI: a walk keeps them after a refusal.
	it("keeps web search engines and on-device models", () => {
		const engines = (["exa", "firecrawl", "searxng", "duckduckgo"] as const).map(id => getBundledModel("web", id));
		const onDevice = (["lfm2.5-350m", "falcon-h1-90m"] as const).map(id => getBundledModel("local", id));
		for (const candidate of [...engines, ...onDevice]) {
			if (!candidate) throw new Error("Expected the bundled search and local models");
			expect(candidate.identity.class).toBe("unknown");
			expect(refusalSkipsRoute(candidate)).toBe(false);
		}
	});
});

describe("RefusalWalk", () => {
	it("passes every candidate until an OpenAI attempt is refused, then drops the OpenAI and unknown-family ones", () => {
		const walk = new RefusalWalk();
		const walked: string[] = [];
		for (const candidate of walk.candidates([openai, codex, alias, claude], model => model)) {
			walked.push(candidate.id);
			if (candidate === openai) expect(walk.note(candidate, REFUSAL)).toBe(true);
		}
		expect(walked).toEqual(["gpt-5.5", "claude-sonnet-4-5"]);
		expect(walk.refused).toBe(true);
	});

	// A provider's failed reply carries the code in a code position (`finalize` adds `(code=cyber_policy)` when its
	// text leaves the code out); the bare word alone is no refusal.
	it("reads the refusal from a failed reply as well as from a thrown error", () => {
		const walk = new RefusalWalk();
		expect(walk.note(openai, failedMessage("cyber_policy: flagged"))).toBe(false);
		expect(walk.note(openai, failedMessage("cyber_policy: flagged (code=cyber_policy)"))).toBe(true);
		expect(walk.skips(codex)).toBe(true);
		expect(walk.skips(claude)).toBe(false);
	});

	// A 429 or a 5xx is no judgment of the content: the walk goes on to any family, OpenAI included.
	it("drops nothing after an ordinary failure", () => {
		const walk = new RefusalWalk();
		expect(walk.note(openai, OVERLOADED)).toBe(false);
		expect(walk.note(openai, failedMessage("429 Too Many Requests"))).toBe(false);
		expect([...walk.candidates([codex, alias, claude], model => model)].map(model => model.id)).toEqual([
			"gpt-5.6-sol",
			"sol-review",
			"claude-sonnet-4-5",
		]);
	});

	// Only OpenAI judges content with `cyber_policy`: another family's error that mentions it drops nothing.
	it("drops nothing after a non-OpenAI model's error that mentions cyber_policy", () => {
		const walk = new RefusalWalk();
		expect(walk.note(claude, REFUSAL)).toBe(false);
		expect(walk.skips(codex)).toBe(false);
	});

	// A call a model-call guard held sent nothing: no provider judged the content, even when the guard's reason
	// carries the refusal code. The same text from a provider is the refusal, so these rows can fail.
	const HELD_REASON = "held after an earlier failure (code=cyber_policy)";
	it("drops nothing after a call a model-call guard held", () => {
		const walk = new RefusalWalk();
		expect(AIError.isCyberPolicyRefusal(new Error(HELD_REASON))).toBe(true);
		const held = new ModelCallRefusedError(openai, HELD_REASON);
		expect(walk.note(openai, held)).toBe(false);
		expect(walk.skips(codex)).toBe(false);
	});

	// The same hold, wrapped as a native compaction failure's cause: still nothing was sent.
	it("drops nothing after a held call wrapped in a native compaction failure", () => {
		const walk = new RefusalWalk();
		const wrapped = new NativeCompactionError(new ModelCallRefusedError(openai, HELD_REASON));
		expect(walk.note(openai, wrapped)).toBe(false);
		expect(walk.note(openai, new NativeCompactionError(new Error(HELD_REASON)))).toBe(true);
	});

	// A provider's refusal wrapped as a native compaction failure's cause is the refusal.
	it("reads a provider refusal wrapped in a native compaction failure", () => {
		const walk = new RefusalWalk();
		expect(walk.note(openai, new NativeCompactionError(REFUSAL))).toBe(true);
		expect(walk.skips(codex)).toBe(true);
	});

	// Each request walks with its own object: a refusal in one walk drops nothing from another, and a later
	// request starts with nothing dropped.
	it("keeps each walk's refusal to itself", () => {
		const refused = new RefusalWalk();
		refused.note(openai, REFUSAL);
		const next = new RefusalWalk();
		expect(refused.skips(codex)).toBe(true);
		expect(next.skips(codex)).toBe(false);
		expect([...next.candidates([openai, claude], model => model)].map(model => model.id)).toEqual([
			"gpt-5.5",
			"claude-sonnet-4-5",
		]);
	});
});
