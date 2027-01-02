import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { assistantMsg, userMsg } from "./utilities";

/** About 6,500 tokens: makes each seeded message large. */
const FILLER = ` ${"conversation ".repeat(2_000)}`;
const SIDE_QUESTION = "SIDE-QUESTION";

const base = getBundledModel("openai", "gpt-5.2") as Model;
/** The remote compaction model: OpenAI's native `/responses/compact` lane (V1). */
const model: Model = {
	...base,
	remoteCompaction: { ...base.remoteCompaction, enabled: true, v2StreamingEnabled: false },
};

afterEach(() => {
	vi.restoreAllMocks();
});

interface Send {
	transport: "plain" | "guarded";
	text: string;
}

function reply(streamModel: Model) {
	const stream = new AssistantMessageEventStream();
	const message = {
		...createAssistantMessage("ok"),
		api: streamModel.api,
		provider: streamModel.provider,
		model: streamModel.id,
	};
	queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
	return stream;
}

/**
 * The session's model transports: the plain one (ordinary turns and side turns) records and answers; the guarded one
 * asks the request's send policy first, as the owned transport does. Returns what each request carried.
 */
function fakeTransports(): Send[] {
	const sends: Send[] = [];
	const record = (transport: Send["transport"], context: Context) =>
		sends.push({ transport, text: JSON.stringify(context.messages) });
	const createStreamFn = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slowMode) =>
		createStreamFn(
			streamSettings,
			(streamModel, context) => {
				record("plain", context);
				return reply(streamModel);
			},
			slowMode,
			(policy, streamModel, context) => {
				policy.admit();
				record("guarded", context);
				return reply(streamModel);
			},
		),
	);
	return sends;
}

/** Two exchanges, each message about 6,500 tokens, on `model`'s provider. */
function seeded(dir: string) {
	const manager = SessionManager.inMemory(dir);
	for (const [index, text] of ["first question", "first answer", "second question", "second answer"].entries()) {
		manager.appendMessage(
			index % 2 === 0
				? userMsg(text + FILLER)
				: { ...assistantMsg(text + FILLER), api: model.api, provider: model.provider, model: model.id },
		);
	}
	return manager;
}

describe("a side turn an extension hook starts during a remote compaction attempt", () => {
	/**
	 * An OpenAI session whose fallback chain names Claude, which has no key yet, compacts with remote, then soft.
	 * A `context` hook, once armed and (`during: "attempt"`) reached while compact() runs a remote attempt, adds
	 * Claude's key, asks the attempt's send policy, then starts a side turn with `ctx.runEphemeralTurn`. `run` is
	 * what the session does once the hook is armed. Returns the side turn's requests, the hook's outcome, whether the
	 * policy admitted a send at that point and the other requests.
	 */
	async function sideTurnFromHook(during: "attempt" | "turn", run: (session: AgentSession) => Promise<unknown>) {
		await using kit = new LeanSessionKit("pi-remote-compaction-preparation-", { keys: ["openai"] });
		const sends = fakeTransports();
		const compacts: string[] = [];
		const fetched: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				const address = input instanceof Request ? input.url : String(input);
				fetched.push(address);
				if (!address.endsWith("/responses/compact")) throw new Error(`Unexpected request to ${address}`);
				return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
			}),
		);
		// The policy of the remote attempt compact() is running, while it runs.
		let attempt: { admit(): void } | undefined;
		const realCompact = compactionModule.compact;
		vi.spyOn(compactionModule, "compact").mockImplementation(async (...args: Parameters<typeof realCompact>) => {
			const previous = attempt;
			attempt = args[5]?.attempt?.policy;
			compacts.push(attempt ? "attempt" : "plain");
			try {
				return await realCompact(...args);
			} finally {
				attempt = previous;
			}
		});
		let armed = false;
		let reached: "attempt" | "turn" | undefined;
		let admitted: true | string | undefined;
		let outcome: string | undefined;
		const session = await kit.start({
			model,
			sessionManager: seeded(kit.dir.path()),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"compaction.autoContinue": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote", "soft"],
				"compaction.idleMethodOrder": ["remote", "soft"],
				"retry.enabled": false,
				"retry.fallbackChains": { "openai/gpt-5.2": ["anthropic/claude-opus-5-5"] },
			}),
			extensions: [
				pi =>
					pi.on("context", async (_event, ctx) => {
						if (!armed || (during === "attempt" && !attempt)) return;
						armed = false;
						reached = attempt ? "attempt" : "turn";
						kit.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
						if (attempt) {
							try {
								attempt.admit();
								admitted = true;
							} catch (error) {
								admitted = String(error);
							}
						}
						try {
							await ctx.runEphemeralTurn!({ promptText: SIDE_QUESTION });
							outcome = "sent";
						} catch (error) {
							outcome = String(error);
						}
					}),
			],
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		armed = true;
		await run(session);
		const side = sends.filter(send => send.text.includes(SIDE_QUESTION));
		return {
			reached,
			admitted,
			outcome,
			side: side.map(send => send.transport),
			compacts,
			fetched,
			others: sends.filter(send => !send.text.includes(SIDE_QUESTION)).map(send => send.transport),
		};
	}

	it("is refused, and sends nothing, when the hook runs in the attempt's context build", async () => {
		const result = await sideTurnFromHook("attempt", session => session.compact());
		// The hook ran inside a remote attempt, at a point where its policy refuses every send.
		expect(result.reached).toBe("attempt");
		expect(result.admitted).toEqual(expect.stringContaining("cannot read"));
		expect({ side: result.side, outcome: result.outcome }).toEqual({
			side: [],
			outcome: expect.stringContaining("GuardedEphemeralTurnError"),
		});
	});

	it("control: the same hook in an ordinary turn sends its side turn", async () => {
		const result = await sideTurnFromHook("turn", session => session.prompt("ORDINARY-TURN"));
		expect(result.reached).toBe("turn");
		expect(result.outcome).toBe("sent");
		expect(result.side).toEqual(["plain"]);
	});
});
