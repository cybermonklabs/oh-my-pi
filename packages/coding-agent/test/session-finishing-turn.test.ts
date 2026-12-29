/**
 * `AgentSession.isFinishingTurn()` is how a subagent run tells a continuation of its own turn from a turn
 * somebody else started. The work it reports is invisible in the event stream: between the interrupted
 * turn's end and the continuation's request, nothing else says the session is coming back. A monitor that
 * attaches in that window (an IRC wake during a backoff) would otherwise take the continuation for a turn
 * of its own, and the run that asked for the turn would end with nothing to report.
 *
 * This file covers the TTSR resume gate. The automatic-retry arm is covered by
 * `test/restore-after-stop-before-retry.test.ts` ("reports the turn as still being finished while the
 * retry's continuation is held").
 */
import { afterEach, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

const noUnwrap: Rule = {
	name: "no-unwrap",
	path: "/tmp/no-unwrap.md",
	content: "Do not use .unwrap()",
	condition: ["\\.unwrap\\("],
	_source: { provider: "test", providerName: "test", path: "/tmp/no-unwrap.md", level: "project" },
};

function reply(text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

/** The first response: prose that breaks the rule, then the abort TTSR raises against it. */
function pushRuleBreakingStream(stream: AssistantMessageEventStream, signal: AbortSignal | undefined): void {
	queueMicrotask(() => {
		stream.push({ type: "start", partial: reply("") });
		stream.push({
			type: "text_delta",
			contentIndex: 0,
			delta: "let val = result.unwrap(",
			partial: reply("let val = result.unwrap("),
		});
		signal?.addEventListener(
			"abort",
			() => {
				stream.push({ type: "error", reason: "aborted", error: reply("let val = result.unwrap(", "aborted") });
			},
			{ once: true },
		);
	});
}

it("says it is finishing the turn while the TTSR continuation it scheduled is pending", async () => {
	// The session schedules its continuation through `scheduler.wait`, with blind settle delays this test
	// has no reason to pay: one macrotask hop keeps the ordering and drops the wall-clock time.
	const realWait = scheduler.wait.bind(scheduler);
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => realWait(0, options));
	using dir = TempDir.createSync("@pi-session-finishing-turn-");
	const authStorage = await AuthStorage.create(dir.join("auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled anthropic model missing");
	const ttsrManager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
	});
	ttsrManager.addRule(noUnwrap);

	const holder: { session?: AgentSession } = {};
	let streamCalls = 0;
	let readingAtContinuation: boolean | undefined;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		streamFn: (_model, _context, options) => {
			streamCalls++;
			const stream = new AssistantMessageEventStream();
			if (streamCalls === 1) {
				pushRuleBreakingStream(stream, options?.signal);
				return stream;
			}
			// The continuation's own request: the session is finishing the turn the rule interrupted.
			readingAtContinuation = holder.session?.isFinishingTurn();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: reply("") });
				stream.push({ type: "done", reason: "stop", message: reply('Fixed: let val = result.expect("msg")') });
			});
			return stream;
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(dir.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		ttsrManager,
	});
	holder.session = session;
	cleanups.push(() => session.dispose());

	// The control: a session that has run nothing is finishing nothing, so the reading below can fail.
	expect(session.isFinishingTurn()).toBe(false);

	await session.prompt("Write some Rust code");

	expect(streamCalls).toBeGreaterThanOrEqual(2);
	expect(readingAtContinuation).toBe(true);
	// And once the turn is done, the next turn belongs to whoever starts it.
	expect(session.isFinishingTurn()).toBe(false);
}, 30_000);
