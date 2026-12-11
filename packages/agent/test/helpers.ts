import type { AssistantMessage, Model, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { recordDispatchRefusal } from "@oh-my-pi/pi-ai/utils/dispatch-hold";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { AgentRunRefusal } from "../src/types";

/** Creates a Codex model whose provider policy enables Harmony leak mitigation. */
export function createHarmonyMitigationModel(): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-5.4",
		name: "GPT-5.4",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.example/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	});
}

/** Runs `fn` with `PI_DIALECT` unset, so the agent calls tools natively, and puts the variable back after it. */
export async function withNativeDialectEnv<T>(fn: () => T | Promise<T>): Promise<T> {
	const previous = Bun.env.PI_DIALECT;
	delete Bun.env.PI_DIALECT;
	try {
		return await fn();
	} finally {
		if (previous === undefined) {
			delete Bun.env.PI_DIALECT;
		} else {
			Bun.env.PI_DIALECT = previous;
		}
	}
}

/**
 * Runs the fixture at `fixturePath` as a process of its own with `PI_NO_STRICT` set, which the providers read once,
 * when they load, and neither `PI_DIALECT` nor Claude Code's experimental-beta kill switch; gives what it writes to
 * stdout.
 */
export async function runUnderNoStrict(fixturePath: string): Promise<string> {
	const child = Bun.spawn([process.execPath, fixturePath], {
		env: {
			...process.env,
			PI_NO_STRICT: "1",
			PI_DIALECT: undefined,
			CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: undefined,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`The process exited with ${exitCode}: ${stderr}`);
	return stdout;
}

/** Creates a timestamped user message for agent-loop tests. */
export function createUserMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

/** Creates a timestamped mock assistant message with zero usage. */
export function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

function createUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** The host records the decision before stopping the request's private work. */
export function refusalOwner(signal?: AbortSignal) {
	const lifetime = new AbortController();
	const record = recordDispatchRefusal(signal, error => lifetime.abort(error));
	const owner: AgentRunRefusal = {
		get refusal() {
			return record.refusal;
		},
		refusalSignal: lifetime.signal,
	};
	return { owner, refuse: record.refuse };
}

/** Both provider completion routes use the same result and completed tool-call events. */
export function refusalResponse(
	message: AssistantMessage,
	path: "terminal event" | "trailing result",
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial: message });
	for (const [contentIndex, block] of message.content.entries()) {
		if (block.type === "toolCall") {
			stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
		}
	}
	if (path === "terminal event") {
		stream.push(
			message.stopReason === "error" || message.stopReason === "aborted"
				? { type: "error", reason: message.stopReason, error: message }
				: { type: "done", reason: message.stopReason, message },
		);
	} else {
		stream.end(message);
	}
	return stream;
}

/** Error is the control; the other values cannot safely be converted with String(). */
export function refusalDisplayRows(): ReadonlyArray<readonly [string, unknown]> {
	return [
		["Error", new Error("observer failed")],
		["null-prototype", Object.create(null)],
		[
			"throwing-toString",
			{
				toString() {
					throw new Error("display failed");
				},
			},
		],
	];
}
