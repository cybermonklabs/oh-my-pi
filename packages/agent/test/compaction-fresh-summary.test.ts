import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const PRESERVE_ALL = "preserve all previous-summary information";

function assistant(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
	};
}

function getModel(contextWindow?: number): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
	return contextWindow ? { ...model, contextWindow } : model;
}

function promptOf(context: Context): string {
	const content = context.messages[0]?.content;
	if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Expected one text prompt");
	return content[0].text;
}

/** Keeps all of the previous summary under the update prompt, only the latest facts otherwise; `length` past its limit. */
function stubSummarizer() {
	return vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
		const prompt = promptOf(context);
		const previous = /<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/.exec(prompt)?.[1] ?? "";
		const facts = prompt.match(/fact-\d+-\d+: [a-z ]+/g) ?? [];
		const text = prompt.includes(PRESERVE_ALL)
			? [previous, ...facts.filter(fact => !previous.includes(fact))].join("\n")
			: ["## Critical Context", ...facts.slice(-5)].join("\n");
		const limit = options?.maxTokens ?? Number.POSITIVE_INFINITY;
		return Math.ceil(text.length / 4) > limit ? assistant(text.slice(0, limit * 4), "length") : assistant(text);
	});
}

function factLine(cycle: number, k: number): string {
	return `fact-${cycle}-${k}: ${"detail ".repeat(140)}`;
}

function cycleMessages(cycle: number): AgentMessage[] {
	return [
		{ role: "user", content: Array.from({ length: 4 }, (_, k) => factLine(cycle, k)).join("\n"), timestamp: cycle },
		assistant(`done with cycle ${cycle}`),
	];
}

function earlierFacts(count: number): string {
	return Array.from({ length: count }, (_, k) => factLine(0, k)).join("\n");
}

/** A provider that rejects prompt plus output above `capTokens`, counting `scale` times the local tokenizer. */
function rejectOverflow(capTokens: number, model: Model, scale = 1) {
	const tokenizer = new Tokenizer(model);
	const accepted: { prompt: string; maxTokens: number }[] = [];
	let rejected = 0;
	const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
		const prompt = promptOf(context);
		const maxTokens = options?.maxTokens ?? 0;
		const total = Math.ceil(tokenizer.countTokens(prompt, "strict") * scale) + maxTokens;
		if (total > capTokens) {
			rejected++;
			throw new Error(`400 prompt is too long: ${total} tokens > ${capTokens} maximum`);
		}
		accepted.push({ prompt, maxTokens });
		return assistant("short");
	});
	return { spy, accepted, rejected: () => rejected };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("fresh compaction summaries", () => {
	test("repeated compactions do not grow the carried summary", async () => {
		const spy = stubSummarizer();
		const sizes: number[] = [];
		let summary: string | undefined;
		for (let cycle = 0; cycle < 30; cycle++) {
			summary = await generateSummary(
				cycleMessages(cycle),
				getModel(),
				16_384,
				"test-key",
				undefined,
				undefined,
				summary,
			);
			sizes.push(summary.length);
		}
		expect(spy.mock.calls.length).toBe(30);
		expect(Math.max(...sizes)).toBeLessThan(6 * factLine(0, 0).length);
		expect(sizes[29] - sizes[5]).toBeLessThan(factLine(0, 0).length);
	});

	test("a previous summary larger than 16,384 tokens does not end in length", async () => {
		const spy = stubSummarizer();
		const previous = earlierFacts(130);
		expect(new Tokenizer(getModel()).countTokens(previous, "strict")).toBeGreaterThan(16_384);

		const summary = await generateSummary(
			cycleMessages(1),
			getModel(),
			16_384,
			"test-key",
			undefined,
			undefined,
			previous,
		);

		expect(summary).toContain("fact-1-3");
		const prompt = promptOf(spy.mock.calls[0][1]);
		expect(prompt).not.toContain(PRESERVE_ALL);
		expect(prompt.indexOf("<conversation>\n<previous-summary>\nSummary of the earlier work")).toBe(0);
		expect(prompt).toContain("fact-0-129");
		expect(prompt.indexOf("fact-0-129")).toBeLessThan(prompt.indexOf("fact-1-0"));
		expect(prompt.indexOf("fact-1-0")).toBeLessThan(prompt.indexOf("</conversation>"));
	});

	test("a conversation over several windows carries each result into the next window's head", async () => {
		let call = 0;
		const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async () => assistant(`summary ${++call}`));
		const messages = Array.from({ length: 12 }, (_, i): AgentMessage[] => [
			{ role: "user", content: `turn ${i} ${"work ".repeat(2_000)}`, timestamp: i },
			assistant(`did ${i}`),
		]).flat();

		const summary = await generateSummary(
			messages,
			getModel(40_000),
			16_384,
			"test-key",
			undefined,
			undefined,
			"earlier",
		);

		const prompts = spy.mock.calls.map(c => promptOf(c[1]));
		expect(prompts.length).toBeGreaterThan(1);
		expect(summary).toBe(`summary ${prompts.length}`);
		const heads = ["earlier", ...prompts.slice(1).map((_, i) => `summary ${i + 1}`)];
		prompts.forEach((prompt, i) => {
			expect(prompt).toStartWith(
				`<conversation>\n<previous-summary>\nSummary of the earlier work in this conversation:\n\n${heads[i]}\n</previous-summary>\n\n`,
			);
			expect(prompt).not.toContain(PRESERVE_ALL);
			expect(prompt.match(/<previous-summary>/g)).toHaveLength(1);
		});
		for (let i = 0; i < 12; i++) {
			expect(prompts.filter(prompt => prompt.includes(`turn ${i} `))).toHaveLength(1);
		}
	});

	test("a carried summary that fills most of the input leaves each new message whole and fits the window", async () => {
		const model = getModel(40_000);
		const { accepted, rejected } = rejectOverflow(40_000, model);
		const previous = earlierFacts(155);
		const carried = new Tokenizer(model).countTokens(previous, "strict");
		expect(carried).toBeGreaterThan(21_000);
		expect(carried).toBeLessThan(24_000);
		const messages = Array.from({ length: 2 }, (_, i): AgentMessage[] => [
			{ role: "user", content: `turn ${i} ${"work ".repeat(2_000)}END-OF-TURN-${i}`, timestamp: i },
			assistant(`did ${i}`),
		]).flat();

		expect(await generateSummary(messages, model, 16_384, "test-key", undefined, undefined, previous)).toBe("short");

		expect(rejected()).toBe(0);
		for (const { prompt } of accepted) expect(prompt).not.toContain("characters truncated");
		for (let i = 0; i < 2; i++) expect(accepted.some(({ prompt }) => prompt.includes(`END-OF-TURN-${i}`))).toBe(true);
	});

	test("an overflow on a window at the input floor retries with the fallback output cap", async () => {
		const model = getModel();
		const { accepted, rejected } = rejectOverflow(200_000, model, 1.7);
		const previous = earlierFacts(620);
		expect(new Tokenizer(model).countTokens(previous, "strict")).toBeGreaterThan(85_000);

		expect(await generateSummary(cycleMessages(1), model, 16_384, "test-key", undefined, undefined, previous)).toBe(
			"short",
		);

		expect(rejected()).toBe(1);
		expect(accepted.map(({ maxTokens }) => maxTokens)).toEqual([13_107]);
	});

	test("a window below the input floor with too little output room splits on a message boundary unsent", async () => {
		const model = getModel(40_000);
		const { accepted, rejected } = rejectOverflow(40_000, model);
		const previous = earlierFacts(245);
		const carried = new Tokenizer(model).countTokens(previous, "strict");
		expect(carried).toBeGreaterThan(34_000);
		expect(carried).toBeLessThan(37_000);
		const messages = [0, 1].map((i): AgentMessage => ({
			role: "user",
			content: `turn ${i} ${"work ".repeat(2_000)}END-OF-TURN-${i}`,
			timestamp: i,
		}));

		expect(await generateSummary(messages, model, 16_384, "test-key", undefined, undefined, previous)).toBe("short");

		expect(rejected()).toBe(0);
		expect(accepted).toHaveLength(2);
		for (const { prompt } of accepted) expect(prompt).not.toContain("characters truncated");
		accepted.forEach(({ prompt }, i) => expect(prompt).toContain(`END-OF-TURN-${i}`));
	});

	test("a model output limit below 1,024 tokens is sent as is", async () => {
		const model = { ...getModel(), maxTokens: 512 };
		const { accepted } = rejectOverflow(200_000, model);

		await generateSummary(cycleMessages(1), model, 16_384, "test-key");

		expect(accepted.map(({ maxTokens }) => maxTokens)).toEqual([512]);
	});

	test("a provider window smaller than the catalog's drops the output allowance to the fallback cap", async () => {
		const model = getModel(1_000_000);
		const { accepted, rejected } = rejectOverflow(150_000, model);
		const previous = earlierFacts(500);
		expect(new Tokenizer(model).countTokens(previous, "strict")).toBeGreaterThan(70_000);
		const messages = Array.from({ length: 60 }, (_, i): AgentMessage[] => [
			{ role: "user", content: `turn ${i} ${"work ".repeat(2_000)}`, timestamp: i },
			assistant(`did ${i}`),
		]).flat();

		expect(await generateSummary(messages, model, 16_384, "test-key", undefined, undefined, previous)).toBe("short");

		expect(rejected()).toBeGreaterThan(0);
		for (const { maxTokens } of accepted) expect(maxTokens).toBe(13_107);
		expect(accepted[0].prompt).toContain("turn 0 ");
		expect(accepted.at(-1)?.prompt).toContain("turn 59 ");
	});

	test("a model whose output limit equals its window keeps prompt plus output inside the window", async () => {
		const model = { ...getModel(8_192), maxTokens: 8_192 };
		const { accepted, rejected } = rejectOverflow(8_192, model);

		expect(await generateSummary(cycleMessages(1), model, 16_384, "test-key")).toBe("short");

		expect(rejected()).toBe(0);
		expect(accepted).toHaveLength(1);
	});
});
