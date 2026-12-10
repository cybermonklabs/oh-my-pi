import { afterEach, beforeEach, describe, expect, it, mock as bunMock, spyOn } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";

function llmText(message: Context["messages"][number]): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** Holds the first image normalization after `armed` is set until `release`; every other one runs as usual. */
function holdNormalization() {
	const gate = { armed: false, reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
	const normalize = imageLoading.normalizeModelContextImages;
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
		if (!gate.armed) return normalize(images, options);
		gate.armed = false;
		gate.reached.resolve();
		await gate.release.promise;
		return images;
	});
	return gate;
}

/** The single notice of the call that carries `prefix`'s message sits right before that message and names `m1`. */
function expectNoticeRightBefore(texts: readonly string[], prefix: string): void {
	const messageIndex = texts.findIndex(text => text.startsWith(`${prefix} <MDL id="1" agent="m1"`));
	expect(messageIndex).toBeGreaterThan(-1);
	const notices = texts.flatMap((text, index) => (text.includes("Now available:") ? [index] : []));
	expect(notices).toEqual([messageIndex - 1]);
	expect(texts[messageIndex - 1]).toContain("`m1`");
}

describe("AgentSession session-agent notice races with a queued mention", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-preparing-mention-notice-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
		bunMock.restore();
	});

	/**
	 * A session with a `probe` tool whose model calls follow `responses`, then answer "ok", with `^openai/gpt-test`
	 * taggable.
	 */
	function createMentionSession(
		responses: MockHandler[],
		transformContext?: (messages: AgentMessage[]) => Promise<AgentMessage[]>,
	) {
		const probe: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Returns at once",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "PROBED" }] }),
		};
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses, handler: { content: ["ok"] } });
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", "openai/gpt-test");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [probe], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
			transformContext,
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map([[probe.name, probe]]),
		});
		session = created;
		spyOn(modelRegistry, "getAvailable").mockReturnValue([mock]);
		return { session: created, mock };
	}

	it("a model call made while a mention's message is still prepared does not announce its alias early", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const secondStarted = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		// The first call's tool call makes a second call follow in the same run.
		const { session, mock } = createMentionSession([
			async () => {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
			},
			async () => {
				secondStarted.resolve();
				await releaseSecond.promise;
				return { content: ["between"] };
			},
		]);
		const normalization = holdNormalization();
		const started: Promise<unknown>[] = [];
		try {
			const run = session.prompt("go");
			started.push(run);
			await firstStarted.promise;

			// Hold the steer's image normalization: its alias is minted and its notice built, but the
			// message is not queued yet.
			normalization.armed = true;
			const steering = session.steer("delegate to ^openai/gpt-test");
			started.push(steering);
			await normalization.reached.promise;
			expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");

			// The tool call's continuation goes out while the steer is still prepared.
			releaseFirst.resolve();
			await secondStarted.promise;
			expect(mock.calls[1]!.context.messages.map(llmText).some(text => text.includes("Now available:"))).toBe(false);

			normalization.release.resolve();
			await steering;
			releaseSecond.resolve();
			await run;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expectNoticeRightBefore(mock.calls[2]!.context.messages.map(llmText), "delegate to");
		} finally {
			releaseFirst.resolve();
			releaseSecond.resolve();
			normalization.release.resolve();
			await Promise.allSettled(started);
		}
	});

	it("a mention queued while a model call's notice of its alias is in flight does not announce it again", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const holding = Promise.withResolvers<void>();
		const releaseHold = Promise.withResolvers<void>();
		let hold = false;
		// Holds the first model call that carries a session-agent notice before it opens its turn, so the
		// transcript does not record that notice yet.
		const holdNoticeCall = async (messages: AgentMessage[]) => {
			if (hold && messages.some(message => JSON.stringify(message).includes("Now available:"))) {
				hold = false;
				holding.resolve();
				await releaseHold.promise;
			}
			return messages;
		};
		const { session, mock } = createMentionSession(
			[
				async () => {
					firstStarted.resolve();
					await releaseFirst.promise;
					return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				},
				{ content: ["between"] },
			],
			holdNoticeCall,
		);
		const started: Promise<unknown>[] = [];
		try {
			const run = session.prompt("go");
			started.push(run);
			await firstStarted.promise;
			// The withdrawn follow-up takes its notice along and leaves `m1` tagged but unannounced.
			await session.followUp("delegate to ^openai/gpt-test");
			expect(session.removeQueuedMessage("delegate to ^openai/gpt-test", "followUp")).toBe(true);

			// The tool call's continuation announces `m1`; queue a mention reusing it while that call is held.
			hold = true;
			releaseFirst.resolve();
			await holding.promise;
			const steering = session.steer("again ^openai/gpt-test");
			started.push(steering);
			await steering;
			releaseHold.resolve();
			await run;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			expect(mock.calls[1]!.context.messages.map(llmText).some(text => text.includes("Now available:"))).toBe(true);
			const texts = mock.calls[2]!.context.messages.map(llmText);
			const messageIndex = texts.findIndex(text => text.startsWith('again <MDL id="1" agent="m1"'));
			expect(messageIndex).toBeGreaterThan(-1);
			const notices = texts.flatMap((text, index) => (text.includes("Now available:") ? [index] : []));
			expect(notices).toHaveLength(1);
			expect(notices[0]).toBeLessThan(messageIndex);
			expect(texts[notices[0]!]).toContain("`m1`");
		} finally {
			releaseFirst.resolve();
			releaseHold.resolve();
			await Promise.allSettled(started);
		}
	});

	it("a plain prompt that loses the idle race carries no notice for a mention queued on another message", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const { session, mock } = createMentionSession([
			async () => {
				firstStarted.resolve();
				await releaseFirst.promise;
				return { content: ["done"] };
			},
		]);
		const normalization = holdNormalization();
		const started: Promise<unknown>[] = [];
		try {
			// Idle at its first check, the plain prompt waits in image normalization while another prompt starts a run.
			normalization.armed = true;
			const plain = session.prompt("plain other", { streamingBehavior: "steer" });
			started.push(plain);
			await normalization.reached.promise;
			const run = session.prompt("go");
			started.push(run);
			await firstStarted.promise;
			const followUp = session.followUp("delegate to ^openai/gpt-test");
			started.push(followUp);
			await followUp;

			// The plain prompt now finds the session busy and queues as a steer.
			normalization.release.resolve();
			expect(await plain).toBe(true);
			releaseFirst.resolve();
			await run;
			await session.waitForIdle();

			const texts = mock.calls.at(-1)!.context.messages.map(llmText);
			expect(texts).toContain("plain other");
			expectNoticeRightBefore(texts, "delegate to");
		} finally {
			releaseFirst.resolve();
			normalization.release.resolve();
			await Promise.allSettled(started);
		}
	});
});
