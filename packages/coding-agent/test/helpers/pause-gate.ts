import { vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { type Api, type AssistantMessage, type Model, type ModelSpec, registerCustomApi } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createAssistantMessage, createInMemoryAuthStorage } from "./agent-session-setup";

const API = "pause-held-request-test";
const PROVIDER = "llama.cpp";

/** A chat model whose requests end in {@link answerRequests}, behind pi-ai's own dispatch. */
export const HELD_MODEL = buildModel({
	id: "pause-held-model",
	name: "Pause Held Model",
	api: API,
	provider: PROVIDER,
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 4096,
} as ModelSpec<Api>) as Model<Api>;
export const HELD_MODEL_REF = `${PROVIDER}/${HELD_MODEL.id}`;

/** A registry that offers {@link HELD_MODEL} alone, with a key. */
export function heldModelRegistry(): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(PROVIDER, "test-key");
	const registry = new ModelRegistry(authStorage, "/nonexistent/pause-held-models.yml");
	vi.spyOn(registry, "getAvailable").mockReturnValue([HELD_MODEL]);
	vi.spyOn(registry, "getAll").mockReturnValue([HELD_MODEL]);
	return registry;
}

/** Answers each request to {@link HELD_MODEL} with `answer`, and records the gate's state as each one goes out. */
export function answerRequests(answer: string | AssistantMessage): boolean[] {
	const sent: boolean[] = [];
	registerCustomApi(API, () => {
		sent.push(agentPauseGate.paused);
		const message = typeof answer === "string" ? createAssistantMessage(answer) : answer;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() =>
			stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message }),
		);
		return stream;
	});
	return sent;
}

/** A watch on the gate's one waiting point; {@link observeGateWait} sets it. */
export interface GateWait {
	/** Resolves when work parks on the gate. */
	parked: Promise<void>;
	restore(): void;
}

/** Watches for work that waits for the resume. */
export function observeGateWait(): GateWait {
	const parked = Promise.withResolvers<void>();
	const originalWait = agentPauseGate.waitUntilResumed;
	agentPauseGate.waitUntilResumed = (signal?: AbortSignal) => {
		parked.resolve();
		return originalWait.call(agentPauseGate, signal);
	};
	return {
		parked: parked.promise,
		restore() {
			agentPauseGate.waitUntilResumed = originalWait;
		},
	};
}

/** What {@link acrossPause} saw. */
export interface AcrossPause {
	/** Requests that went out before the resume. */
	paused: number;
	/** Requests that had gone out once the work ended. */
	resumed: number;
	/** `AbortSignal.timeout` budgets that were running while the pause held the work. */
	budgets: number;
}

/**
 * Engages /pause, starts `start`, and resumes once its request parks on the gate. Without a hold the request goes out
 * and the work ends without parking, so the race never hangs.
 */
export async function acrossPause(sent: readonly boolean[], start: () => Promise<unknown>): Promise<AcrossPause> {
	const before = sent.length;
	const wait = observeGateWait();
	const timeout = vi.spyOn(AbortSignal, "timeout");
	try {
		agentPauseGate.pause();
		const run = start().then(
			() => undefined,
			() => undefined,
		);
		await Promise.race([wait.parked, run]);
		const paused = sent.length - before;
		const budgets = timeout.mock.calls.length;
		agentPauseGate.resume();
		await run;
		return { paused, resumed: sent.length - before, budgets };
	} finally {
		timeout.mockRestore();
		wait.restore();
	}
}
