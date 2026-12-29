import { expect, test } from "bun:test";
import { generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
  bedrockTestModel,
  capturingBedrockFetch,
  withSkippedBedrockAuth,
} from "../../ai/test/helpers/bedrock-stream";

// One compaction for each size of the history, of the extra context, and each thinking level: finished or not, and calls.

const WINDOW = 200_000;
interface Call {
  input: number;
  output: number;
  budget?: number;
  refused?: string;
}

function anthropicStream(model: string, input: number): Response {
  const events = [
    {
      type: "message_start",
      message: { id: "msg", model, usage: { input_tokens: input, output_tokens: 0 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

/** A history of turns of 5,000 tokens each, as a session of `tokens` tokens has them. */
function turns(tokens: number) {
  return Array.from({ length: Math.round(tokens / 5_000) }, (_, i) => ({
    role: "user" as const,
    content: `turn ${i}${" task".repeat(5_000)}`,
    timestamp: i,
  }));
}
const EXTRAS = [
  0, 2_000, 10_000, 20_000, 30_000, 40_000, 44_000, 48_000, 50_000, 51_000, 52_000, 54_000, 60_000,
];
const HISTORIES = [100_000, 140_000, 145_000, 150_000, 180_000, 300_000];
const LEVELS = [
  ThinkingLevel.Off,
  ThinkingLevel.Minimal,
  ThinkingLevel.Medium,
  ThinkingLevel.High,
] as const;

async function bodyOf(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const bytes = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
  const gzip = new Headers(init?.headers).get("content-encoding") === "gzip";
  return JSON.parse(new TextDecoder().decode(gzip ? Bun.gunzipSync(bytes) : bytes));
}
const texts = (blocks: unknown): string =>
  ((blocks ?? []) as { text?: string }[]).map((block) => block.text ?? "").join("\n");

const rows: unknown[] = [];

test("measure: Anthropic with an OAuth key", async () => {
  const model: Model = {
    ...getBundledModel("anthropic", "claude-sonnet-4-5"),
    id: "claude-sonnet-4-20250514",
    contextWindow: WINDOW,
    maxTokens: 64_000,
  };
  const tokenizer = new Tokenizer(model);
  for (const level of LEVELS)
    for (const extra of EXTRAS)
      for (const tokens of HISTORIES) {
        {
          const history = turns(tokens);
          const calls: Call[] = [];
          const answer = await generateSummary(
            history,
            model,
            16_384,
            "sk-ant-oat01-test",
            undefined,
            undefined,
            undefined,
            {
              oneshotRetry: false,
              thinkingLevel: level,
              extraContext: extra ? [" extra".repeat(extra)] : undefined,
              fetch: async (_input, init) => {
                const body = (await bodyOf(init)) as {
                  max_tokens: number;
                  system?: unknown;
                  messages: { content: unknown }[];
                };
                const input = tokenizer.countTokens(
                  `${texts(body.system)}\n${texts(body.messages[0]?.content)}`,
                  "strict",
                );
                const total = input + body.max_tokens;
                const refused = total > WINDOW ? "overflow" : undefined;
                calls.push({ input, output: body.max_tokens, refused });
                if (!refused) return anthropicStream(model.id, input);
                return Response.json(
                  {
                    type: "error",
                    error: {
                      type: "invalid_request_error",
                      message: `prompt is too long: ${total} tokens > ${WINDOW} maximum`,
                    },
                  },
                  { status: 400 },
                );
              },
            },
          ).catch((error: Error) => error.message.slice(0, 160));
          rows.push({
            provider: "anthropic-oauth",
            level,
            extra,
            tokens,
            done: answer === "ok",
            answer,
            calls,
          });
        }
      }
  expect(rows.length).toBeGreaterThan(0);
}, 900_000);

test("measure: Bedrock with a thinking budget", async () => {
  await withSkippedBedrockAuth(async () => {
    const success = capturingBedrockFetch({});
    const run = async (level: ThinkingLevel, extra: number, tokens: number) => {
      const model = bedrockTestModel({
        id: "anthropic.claude-sonnet-4-5-v1",
        reasoning: true,
        maxTokens: 64_000,
        thinking: {
          mode: "budget",
          efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High],
        },
      });
      const tokenizer = new Tokenizer(model);
      const history = turns(tokens);
      const calls: Call[] = [];
      const answer = await generateSummary(
        history,
        model,
        16_384,
        "key",
        undefined,
        undefined,
        undefined,
        {
          oneshotRetry: false,
          thinkingLevel: level,
          extraContext: extra ? [" extra".repeat(extra)] : undefined,
          fetch: async (input, init) => {
            const body = (await bodyOf(init)) as {
              system?: unknown;
              messages: { content: unknown }[];
              inferenceConfig?: { maxTokens?: number };
              additionalModelRequestFields?: { thinking?: { budget_tokens?: number } };
            };
            const size = tokenizer.countTokens(
              `${texts(body.system)}\n${texts(body.messages[0]?.content)}`,
              "strict",
            );
            const output = body.inferenceConfig?.maxTokens ?? 0;
            const budget = body.additionalModelRequestFields?.thinking?.budget_tokens;
            const refused =
              budget !== undefined && budget < 1_024
                ? "budget"
                : size + output > WINDOW
                  ? "overflow"
                  : undefined;
            calls.push({ input: size, output, budget, refused });
            if (!refused) return success(input, init);
            const message =
              refused === "budget"
                ? "thinking.enabled.budget_tokens: Input should be greater than or equal to 1024"
                : `prompt is too long: ${size + output} tokens > ${WINDOW} maximum`;
            return Response.json(
              { message },
              { status: 400, headers: { "x-amzn-errortype": "ValidationException" } },
            );
          },
        },
      ).catch((error: Error) => error.message.slice(0, 160));
      rows.push({
        provider: "bedrock",
        level,
        extra,
        tokens,
        done: answer === "hi",
        answer,
        calls,
      });
    };
    for (const level of LEVELS)
      for (const extra of EXTRAS) for (const tokens of HISTORIES) await run(level, extra, tokens);
  });
  await Bun.write(Bun.stdout, `TODAY ${JSON.stringify(rows)}\n`);
  expect(rows.length).toBeGreaterThan(50);
}, 900_000);
