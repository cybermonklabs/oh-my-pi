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
	 * A session whose first model call waits for `releaseFirst`, then calls the `probe` tool, so another call follows
	 * in the same run; the calls after it follow `later`, then answer "ok". `^openai/gpt-test` is taggable.
	 */
	function createProbeSession(
		later: MockHandler[],
		transformContext?: (messages: AgentMessage[]) => Promise<AgentMessage[]>,
	) {
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const probe: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Returns at once",
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text", text: "PROBED" }] }),
		};
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [
				async () => {
					firstStarted.resolve();
					await releaseFirst.promise;
					return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				},
				...later,
			],
			handler: { content: ["ok"] },
		});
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
		return { session: created, mock, firstStarted, releaseFirst };
	}

	it("a model call made while a mention's message is still prepared does not announce its alias early", async () => {
		const secondStarted = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		const { session, mock, firstStarted, releaseFirst } = createProbeSession([
			async () => {
				secondStarted.resolve();
				await releaseSecond.promise;
				return { content: ["between"] };
			},
		]);

		const run = session.prompt("go");
		await firstStarted.promise;

		// Hold the steer's image normalization: its alias is minted and its notice built, but the
		// message is not queued yet. Later normalizations run as usual.
		const normalizing = Promise.withResolvers<void>();
		const releaseNormalize = Promise.withResolvers<void>();
		const normalize = imageLoading.normalizeModelContextImages;
		let held = false;
		spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
			if (held) return normalize(images, options);
			held = true;
			normalizing.resolve();
			await releaseNormalize.promise;
			return images;
		});
		const steering = session.steer("delegate to ^openai/gpt-test");
		await normalizing.promise;
		expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");

		// The tool call's continuation goes out while the steer is still prepared.
		releaseFirst.resolve();
		await secondStarted.promise;
		expect(mock.calls[1]!.context.messages.map(llmText).some(text => text.includes("Now available:"))).toBe(false);

		releaseNormalize.resolve();
		await steering;
		releaseSecond.resolve();
		await run;
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		const texts = mock.calls[2]!.context.messages.map(llmText);
		const messageIndex = texts.findIndex(text => text.startsWith('delegate to <MDL id="1" agent="m1"'));
		expect(messageIndex).toBeGreaterThan(-1);
		const notices = texts.flatMap((text, index) => (text.includes("Now available:") ? [index] : []));
		expect(notices).toEqual([messageIndex - 1]);
		expect(texts[messageIndex - 1]).toContain("`m1`");
	});

	it("a mention queued while a model call's notice of its alias is in flight does not announce it again", async () => {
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
		const { session, mock, firstStarted, releaseFirst } = createProbeSession(
			[{ content: ["between"] }],
			holdNoticeCall,
		);

		const run = session.prompt("go");
		await firstStarted.promise;
		// The withdrawn follow-up takes its notice along and leaves `m1` tagged but unannounced.
		await session.followUp("delegate to ^openai/gpt-test");
		expect(session.removeQueuedMessage("delegate to ^openai/gpt-test", "followUp")).toBe(true);

		// The tool call's continuation announces `m1`; queue a mention reusing it while that call is held.
		hold = true;
		releaseFirst.resolve();
		await holding.promise;
		await session.steer("again ^openai/gpt-test");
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
	});
});
