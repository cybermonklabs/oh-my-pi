import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { compileCompatRules } from "../scripts/compat-compiler";
import { resolveModelPolicy } from "../src/compat/resolve";
import committedRules from "../src/compat/rules.json" with { type: "json" };
import { getBundledModels, getBundledProviders } from "../src/models";

const RESPONSES_APIS = new Set(["openai-responses", "openai-codex-responses", "azure-openai-responses"]);

/** A GPT row's revision as major and minor, or undefined for an id that names no GPT revision. */
function gptRevision(id: string): number | undefined {
	const match = /(?:^|[/.])gpt-(\d+)(?:\.(\d+))?(?=$|[-:@])/.exec(id);
	return match ? Number(match[1]) + Number(match[2] ?? 0) / 10 : undefined;
}

const BASE_URLS = ["https://api.openai.com/v1", "http://responses-gateway.test.local:4000/v1"];
const GPT62_IDS = ["gpt-6.2-sol", "gpt-6.2-astra"];
const CASES = [
	...GPT62_IDS.map(id => ({ id, prefixBinding: true })),
	{ id: "gpt-6.3", prefixBinding: true },
	{ id: "gpt-7", prefixBinding: true },
	{ id: "gpt-10", prefixBinding: undefined },
];

describe("catalog prefix binding", () => {
	test("(a) binds a bundled GPT row on a Responses API exactly from revision 6.2 up to 10, and binds no other GPT row", () => {
		const wrong: string[] = [];
		let gptBound = 0;
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider)) {
				const revision = gptRevision(model.id);
				const bound = model.thinking?.prefixBinding === true;
				if (revision === undefined) {
					if (bound && !model.id.includes("claude")) wrong.push(`${provider}/${model.id} (${model.api}) bound`);
					continue;
				}
				const expected = RESPONSES_APIS.has(model.api) && revision >= 6.2 && revision < 10;
				if (bound !== expected) wrong.push(`${provider}/${model.id} (${model.api}) bound=${bound}`);
				if (bound) gptBound++;
			}
		}
		expect(wrong).toEqual([]);
		// The bundled catalog holds GPT-6.2 rows on the Responses APIs: an empty count would test nothing.
		expect(gptBound).toBeGreaterThan(0);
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
