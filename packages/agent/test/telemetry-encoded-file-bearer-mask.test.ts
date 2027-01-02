import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentMessage, AgentTool, StreamFn } from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { createUserMessage } from "./helpers";

const BROKER_URL = "https://fixture-broker.example";
/** A bearer with a quote and a backslash, which the credential file's JSON holds escaped. */
const QUOTED = 'telemetry"Quoted\\Bearer03';
/** The credential file's text, as an error that quotes the file holds it. */
const FILE_TEXT = JSON.stringify({ url: BROKER_URL, token: QUOTED });
/** The file's text inside a JSON document, as a tool that prints its output as JSON holds it. */
const NESTED_TEXT = JSON.stringify({ output: FILE_TEXT });
const QUOTE = `read ${FILE_TEXT} and ${NESTED_TEXT}`;

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer(
	"encoded-file-bearer-mask",
);
const toolSchema = type({ value: type("string") });

let temp: TempDir;
let previousTokenFile: string | undefined;

beforeAll(async () => {
	temp = await TempDir.create("@pi-agent-telemetry-encoded-bearer-");
	const file = path.join(temp.path(), "broker.json");
	await fs.writeFile(file, FILE_TEXT, { mode: 0o600 });
	previousTokenFile = process.env.OMP_AUTH_BROKER_TOKEN_FILE;
	process.env.OMP_AUTH_BROKER_TOKEN_FILE = file;
	await resolveAuthBrokerConfig({ agentDir: temp.path() });
});

afterEach(() => {
	exporter.reset();
});

afterAll(async () => {
	if (previousTokenFile === undefined) delete process.env.OMP_AUTH_BROKER_TOKEN_FILE;
	else process.env.OMP_AUTH_BROKER_TOKEN_FILE = previousTokenFile;
	await temp.remove();
});

/** Runs one loop over `responses` with telemetry whose content capture is off, until it ends or throws. */
async function runWithoutContentCapture(responses: MockResponse[], tools: AgentTool[], stream?: StreamFn) {
	const mock = createMockModel({ id: "mock-model", provider: "mock-provider", responses });
	const loop = agentLoop(
		[createUserMessage("hi")],
		{ systemPrompt: [], messages: [], tools },
		{
			model: mock.model,
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
			telemetry: { tracer, captureMessageContent: "none" },
		},
		undefined,
		stream ?? mock.stream,
	);
	try {
		for await (const _ of loop);
	} catch {}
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

/** The forms an error's text can carry the bearer in: as written, and JSON-escaped once and twice. */
const FORMS = [QUOTED, JSON.stringify(QUOTED).slice(1, -1), JSON.stringify(JSON.stringify(QUOTED)).slice(2, -2)];

/** Each exported error text that holds a form of the bearer, or from which parsing its JSON recovers the bearer. */
function leaks(): Array<{ readonly span: string; readonly form: string }> {
	const texts = exportedErrorText();
	expect(texts.length).toBeGreaterThan(1);
	return texts.flatMap(({ span, text }) => {
		const found = FORMS.filter(form => text.includes(form)).map(form => ({ span, form }));
		const start = text.indexOf("{");
		const end = text.indexOf("}", start);
		if (start === -1 || end === -1) return found;
		const parsed: unknown = JSON.parse(text.slice(start, end + 1));
		const token = parsed !== null && typeof parsed === "object" && "token" in parsed ? parsed.token : undefined;
		return token === QUOTED ? [...found, { span, form: "parsed" }] : found;
	});
}

describe("telemetry of an error that quotes the credential file's JSON, whose bearer holds a quote and a backslash", () => {
	it("masks every form of the bearer in a tool span's status message and exception event", async () => {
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
		expect(exporter.getFinishedSpans().some(span => span.name === "execute_tool fail")).toBe(true);
		expect(leaks()).toEqual([]);
	});

	it("masks every form of the bearer in a failed chat span's status message and exception event", async () => {
		const failing: StreamFn = () => {
			throw new Error(QUOTE);
		};
		await runWithoutContentCapture([], [], failing);
		expect(exporter.getFinishedSpans().some(span => span.name === "chat mock-model")).toBe(true);
		expect(leaks()).toEqual([]);
	});
});
