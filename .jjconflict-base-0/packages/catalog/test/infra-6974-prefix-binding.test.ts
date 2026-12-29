import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { compileCompatRules } from "../scripts/compat-compiler";
import { resolveModelPolicy } from "../src/compat/resolve";
import committedRules from "../src/compat/rules.json" with { type: "json" };
import { getBundledModels, getBundledProviders } from "../src/models";

// The full set of prefix-bound rows before adding the GPT-6.2 rule.
const BUNDLED_PREFIX_BOUND = [
	"amazon-bedrock/anthropic.claude-haiku-5-5",
	"amazon-bedrock/anthropic.claude-opus-5-5",
	"amazon-bedrock/anthropic.claude-sonnet-5-5",
	"amazon-bedrock/au.anthropic.claude-haiku-5-5",
	"amazon-bedrock/au.anthropic.claude-opus-5-5",
	"amazon-bedrock/eu.anthropic.claude-fable-5-1",
	"amazon-bedrock/eu.anthropic.claude-haiku-5-5",
	"amazon-bedrock/eu.anthropic.claude-opus-5-5",
	"amazon-bedrock/eu.anthropic.claude-sonnet-5-5",
	"amazon-bedrock/global.anthropic.claude-fable-5-1",
	"amazon-bedrock/global.anthropic.claude-haiku-5-5",
	"amazon-bedrock/global.anthropic.claude-opus-5-5",
	"amazon-bedrock/global.anthropic.claude-sonnet-5-5",
	"amazon-bedrock/jp.anthropic.claude-haiku-5-5",
	"amazon-bedrock/jp.anthropic.claude-opus-5-5",
	"amazon-bedrock/us-gov.anthropic.claude-fable-5-1",
	"amazon-bedrock/us-gov.anthropic.claude-haiku-5-5",
	"amazon-bedrock/us-gov.anthropic.claude-opus-5-5",
	"amazon-bedrock/us-gov.anthropic.claude-sonnet-5-5",
	"amazon-bedrock/us.anthropic.claude-fable-5-1",
	"amazon-bedrock/us.anthropic.claude-haiku-5-5",
	"amazon-bedrock/us.anthropic.claude-opus-5-5",
	"amazon-bedrock/us.anthropic.claude-sonnet-5-5",
	"anthropic/claude-fable-5-1",
	"anthropic/claude-fable-5-2",
	"anthropic/claude-haiku-5-5",
	"anthropic/claude-mythos-5-1",
	"anthropic/claude-mythos-5-2",
	"anthropic/claude-opus-5-5",
	"anthropic/claude-sonnet-5-5",
	"cloudflare-ai-gateway/anthropic/claude-fable-5.1",
	"cloudflare-ai-gateway/anthropic/claude-haiku-5.5",
	"cloudflare-ai-gateway/anthropic/claude-opus-5.5",
	"cloudflare-ai-gateway/anthropic/claude-sonnet-5.5",
	"commandcode/claude-fable-5-1",
	"commandcode/claude-opus-5-5",
	"commandcode/claude-sonnet-5-5",
	"cursor/claude-fable-5-1-high",
	"cursor/claude-fable-5-1-low",
	"cursor/claude-fable-5-1-max",
	"cursor/claude-fable-5-1-medium",
	"cursor/claude-fable-5-1-xhigh",
	"cursor/claude-opus-5-5",
	"cursor/claude-opus-5-5-fast",
	"deepinfra/anthropic/claude-opus-5-5",
	"deepinfra/anthropic/claude-sonnet-5-5",
	"github-copilot/claude-fable-5.1",
	"github-copilot/claude-haiku-5.5",
	"github-copilot/claude-opus-5.5",
	"github-copilot/claude-sonnet-5.5",
	"google-antigravity/claude-opus-5-5",
	"google-antigravity/claude-sonnet-5-5",
	"google-vertex/claude-fable-5-1@default",
	"google-vertex/claude-haiku-5-5@default",
	"google-vertex/claude-opus-5-5@default",
	"google-vertex/claude-sonnet-5-5@default",
	"kilo/anthropic/claude-fable-5.1",
	"kilo/anthropic/claude-haiku-5.5",
	"kilo/anthropic/claude-opus-5.5",
	"kilo/anthropic/claude-sonnet-5.5",
	"nanogpt/anthropic/claude-fable-5.1",
	"nanogpt/anthropic/claude-haiku-5.5",
	"nanogpt/anthropic/claude-opus-5.5",
	"nanogpt/anthropic/claude-sonnet-5.5",
	"nanogpt/anthropic/claude-sonnet-5.5:thinking",
	"opencode-go/claude-haiku-5-5",
	"opencode-zen/claude-fable-5-1",
	"opencode-zen/claude-haiku-5-5",
	"opencode-zen/claude-opus-5-5",
	"opencode-zen/claude-sonnet-5-5",
	"openrouter/anthropic/claude-fable-5.1",
	"openrouter/anthropic/claude-fable-5.1:batch",
	"openrouter/anthropic/claude-haiku-5.5",
	"openrouter/anthropic/claude-haiku-5.5:batch",
	"openrouter/anthropic/claude-opus-5.5",
	"openrouter/anthropic/claude-opus-5.5:batch",
	"openrouter/anthropic/claude-sonnet-5.5",
	"openrouter/anthropic/claude-sonnet-5.5:batch",
	"snowflake/claude-opus-5-5",
	"venice/claude-fable-5-1",
	"venice/claude-haiku-5-5",
	"venice/claude-opus-5-5",
	"venice/claude-opus-5-5-fast",
	"venice/claude-sonnet-5-5",
	"vercel-ai-gateway/anthropic/claude-fable-5.1",
	"vercel-ai-gateway/anthropic/claude-fable-5.1-batch",
	"vercel-ai-gateway/anthropic/claude-haiku-5.5",
	"vercel-ai-gateway/anthropic/claude-haiku-5.5-batch",
	"vercel-ai-gateway/anthropic/claude-opus-5.5",
	"vercel-ai-gateway/anthropic/claude-opus-5.5-batch",
	"vercel-ai-gateway/anthropic/claude-opus-5.5-fast",
	"vercel-ai-gateway/anthropic/claude-sonnet-5.5",
	"vercel-ai-gateway/anthropic/claude-sonnet-5.5-batch",
	"zenmux/anthropic/claude-fable-5.1",
	"zenmux/anthropic/claude-haiku-5.5",
	"zenmux/anthropic/claude-opus-5.5",
	"zenmux/anthropic/claude-sonnet-5.5",
];

const BASE_URLS = ["https://api.openai.com/v1", "http://model-gateway.model-gateway.svc.cluster.local:4000/v1"];
const GPT62_IDS = ["gpt-6.2-sol", "gpt-6.2-astra"];
const CASES = [
	...GPT62_IDS.map(id => ({ id, prefixBinding: true })),
	{ id: "gpt-6.3", prefixBinding: true },
	{ id: "gpt-7", prefixBinding: true },
	{ id: "gpt-10", prefixBinding: undefined },
];

describe("catalog prefix binding", () => {
	test("(a) keeps exactly the bundled prefix-bound rows", () => {
		const bound: string[] = [];
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider)) {
				if (model.thinking?.prefixBinding === true) bound.push(`${provider}/${model.id}`);
			}
		}
		expect(bound.sort()).toEqual(BUNDLED_PREFIX_BOUND);
	});

	const otherResponsesApis = ["openai-codex-responses", "azure-openai-responses"] as const;
	const responsesCases = [
		...CASES.map(row => ({ ...row, api: "openai-responses" as const })),
		...otherResponsesApis.flatMap(api => GPT62_IDS.map(id => ({ id, api, prefixBinding: true }))),
	];
	for (const baseUrl of BASE_URLS) {
		for (const { id, prefixBinding, api } of responsesCases) {
			const address = api === "openai-responses" ? baseUrl : `${baseUrl} on ${api}`;
			test(`(b) ${id} at ${address} resolves prefixBinding=${prefixBinding}`, () => {
				const { thinking } = resolveModelPolicy({
					id,
					name: id,
					provider: "openai",
					api,
					baseUrl,
					reasoning: true,
					input: ["text"],
					contextWindow: 272_000,
					maxTokens: 128_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				});
				if (thinking?.prefixBinding === prefixBinding) return;
				const expected = JSON.stringify({ ...thinking, prefixBinding });
				const actual = JSON.stringify(thinking);
				const utf8 = new TextEncoder();
				const before = utf8.encode(expected);
				const after = utf8.encode(actual);
				let byte = 0;
				while (byte < before.length && before[byte] === after[byte]) byte++;
				throw new Error(
					`${id} at ${address} resolved prefixBinding=${thinking?.prefixBinding}, expected ${prefixBinding}; first difference at byte ${byte} in thinking (expected ${expected}, resolved ${actual})`,
				);
			});
		}
	}

	// The rule binds the Responses APIs alone: on another API a GPT-6.2 keeps the value it had before the rule,
	// since Bedrock Converse and Anthropic-wire paths read the flag as Claude's thinking-binding controls.
	for (const api of ["bedrock-converse-stream", "anthropic-messages", "openai-completions"] as const) {
		test(`(d) gpt-6.2-sol on ${api} stays unbound`, () => {
			const { thinking } = resolveModelPolicy({
				id: "gpt-6.2-sol",
				name: "gpt-6.2-sol",
				provider: api === "bedrock-converse-stream" ? "amazon-bedrock" : "openai",
				api,
				baseUrl: BASE_URLS[1],
				reasoning: true,
				input: ["text"],
				contextWindow: 272_000,
				maxTokens: 128_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
			expect(thinking?.prefixBinding, `gpt-6.2-sol on ${api}: ${JSON.stringify(thinking)}`).toBeUndefined();
		});
	}

	test("(c) rules.json matches a fresh compile, as in compat-compile.test.ts", async () => {
		expect(await compileCompatRules(path.join(import.meta.dir, "../src/compat/rules"))).toEqual(committedRules);
	});
});
