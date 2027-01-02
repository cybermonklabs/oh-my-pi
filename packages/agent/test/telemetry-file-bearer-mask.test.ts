import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentRunSummary } from "@oh-my-pi/pi-agent-core/run-collector";
import { GenAIAttr } from "@oh-my-pi/pi-agent-core/telemetry";
import type { AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { createUserMessage } from "./helpers";

const OLD_BEARER = "telemetry-old-file-bearer";
const NEW_BEARER = "telemetry-new-file-bearer";
const MASK = "[auth_broker_token_redacted]";
const QUOTE = `was ${OLD_BEARER}, now ${NEW_BEARER}`;
const MASKED_QUOTE = `was ${MASK}, now ${MASK}`;

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer(
	"file-bearer-mask",
);
const toolSchema = type({ value: type("string") });

let temp: TempDir;
let previousTokenFile: string | undefined;

beforeAll(async () => {
	temp = await TempDir.create("@pi-agent-telemetry-file-bearer-");
	const file = path.join(temp.path(), "broker.json");
	await fs.writeFile(file, JSON.stringify({ url: "https://fixture-broker.example", token: OLD_BEARER }), {
		mode: 0o600,
	});
	previousTokenFile = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
	process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
	await resolveAuthBrokerConfig({ agentDir: temp.path() });
	await fs.writeFile(file, JSON.stringify({ url: "https://fixture-broker.example", token: NEW_BEARER }), {
		mode: 0o600,
	});
});

afterEach(() => {
	exporter.reset();
});

afterAll(async () => {
	if (previousTokenFile === undefined) delete process.env.OMP_AUTH_BROKER_TOKEN_FILE;
	else process.env.OMP_AUTH_BROKER_TOKEN_FILE = previousTokenFile;
	await temp.remove();
});

/**
 * Runs one loop over `responses` with telemetry whose content capture is off, until it ends or throws, and returns
 * the run summaries its telemetry reported.
 */
async function runWithoutContentCapture(
	responses: MockResponse[],
	tools: AgentTool[],
	stream?: StreamFn,
): Promise<AgentRunSummary[]> {
	const summaries: AgentRunSummary[] = [];
	const mock = createMockModel({ id: "mock-model", provider: "mock-provider", responses });
	const loop = agentLoop(
		[createUserMessage("hi")],
		{ systemPrompt: [], messages: [], tools },
		{
			model: mock.model,
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
			telemetry: { tracer, captureMessageContent: "none", onRunEnd: summary => void summaries.push(summary) },
		},
		undefined,
		stream ?? mock.stream,
	);
	try {
		for await (const _ of loop);
	} catch {}
	return summaries;
}

/** Each span's status message and exception-event text, by span name. */
function exportedErrorText(): Array<{ readonly span: string; readonly text: string }> {
	return exporter.getFinishedSpans().flatMap((span: ReadableSpan) => [
		...(span.status.message === undefined ? [] : [{ span: span.name, text: span.status.message }]),
		...span.events
			.filter(event => event.name === "exception")
			.flatMap(event =>
				Object.values(event.attributes ?? {})
					.filter(value => typeof value === "string")
					.map(text => ({ span: span.name, text })),
			),
	]);
}

describe("telemetry of an error that quotes the auth-broker credential file's bearers, after a rotation", () => {
	it("masks both bearers in a tool span's status message and exception event", async () => {
		const fail: AgentTool<typeof toolSchema> = {
			name: "fail",
			label: "fail",
			description: "",
			parameters: toolSchema,
			execute: async () => {
				throw new Error(QUOTE);
			},
		};
		await runWithoutContentCapture(
			[
				{ content: [{ type: "toolCall", id: "tc-1", name: "fail", arguments: { value: "x" } }] },
				{ content: ["done"] },
			],
			[fail],
		);

		const tool = exporter.getFinishedSpans().find(span => span.name === "execute_tool fail");
		expect(tool?.status.message).toBe(MASKED_QUOTE);
		const exception = tool?.events.find(event => event.name === "exception")?.attributes;
		expect(exception?.["exception.message"]).toBe(MASKED_QUOTE);
		expect(String(exception?.["exception.stacktrace"])).toContain(MASKED_QUOTE);
		for (const { span, text } of exportedErrorText()) {
			expect({ span, text }).toEqual({ span, text: expect.not.stringContaining(OLD_BEARER) });
			expect({ span, text }).toEqual({ span, text: expect.not.stringContaining(NEW_BEARER) });
		}
	});

	it("masks both bearers in a failed chat span's status message and exception event", async () => {
		const failing: StreamFn = () => {
			throw new Error(QUOTE);
		};
		await runWithoutContentCapture([], [], failing);

		const chat = exporter.getFinishedSpans().find(span => span.name === "chat mock-model");
		expect(chat?.status.message).toBe(MASKED_QUOTE);
		const exception = chat?.events.find(event => event.name === "exception")?.attributes;
		expect(exception?.["exception.message"]).toBe(MASKED_QUOTE);
		expect(String(exception?.["exception.stacktrace"])).toContain(MASKED_QUOTE);
		const texts = exportedErrorText();
		expect(texts.length).toBeGreaterThan(2);
		for (const { span, text } of texts) {
			expect({ span, text }).toEqual({ span, text: expect.not.stringContaining(OLD_BEARER) });
			expect({ span, text }).toEqual({ span, text: expect.not.stringContaining(NEW_BEARER) });
		}
	});

	it("masks both bearers in the error label of a failed chat, on its span and in the run summary's error counts", async () => {
		const failing: StreamFn = () => {
			const error = new Error("provider failed");
			error.name = `Failure(${QUOTE})`;
			throw error;
		};
		const summaries = await runWithoutContentCapture([], [], failing);

		const chat = exporter.getFinishedSpans().find(span => span.name === "chat mock-model");
		expect(chat?.attributes[GenAIAttr.ErrorType]).toBe(`Failure(${MASKED_QUOTE})`);
		expect(summaries).toHaveLength(1);
		expect(summaries[0].errors.byType).toEqual({ [`Failure(${MASKED_QUOTE})`]: 1 });
		const exported = JSON.stringify([summaries, exporter.getFinishedSpans().map(span => span.attributes)]);
		expect(exported).not.toContain(OLD_BEARER);
		expect(exported).not.toContain(NEW_BEARER);
	});
});
