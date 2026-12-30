import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * A dispose under way (from `beginDispose()` until the dispose it began has ended) rejects new work that could start a
 * turn: a prompt, a custom prompt, or a send with `triggerTurn` or `deliverAs: "aside"`. It does not refuse work admitted
 * before it began: in the cases below that admit work just before it, that work keeps its turn.
 */
describe("AgentSession work sent while a dispose is under way", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-dispose-refuses-new-work-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
	});

	function createHarness(): { session: AgentSession; mock: MockModel } {
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({ provider: "openai", id: "gpt-test", handler: { content: ["Acknowledged."] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock.model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"retry.enabled": false,
		});
		settings.setModelRole("default", `${mock.model.provider}/${mock.model.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map(),
		});
		return { session, mock };
	}

	function card(content: string) {
		return { customType: "ext-card", content, display: false, attribution: "agent" as const };
	}

	it("drops a prompt made after disposal began, with no turn", async () => {
		const { session, mock } = createHarness();
		session.beginDispose();
		const refused = await session.prompt("PROMPT_AFTER_DISPOSE", { throwOnDrop: true }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await session.dispose();

		expect(mock.calls).toHaveLength(0);
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});

	it("drops a custom prompt made after disposal began, with no turn", async () => {
		const { session, mock } = createHarness();
		session.beginDispose();
		const refused = await session.promptCustomMessage(card("CUSTOM_AFTER_DISPOSE"), { throwOnDrop: true }).then(
			() => undefined,
			(error: unknown) => error,
		);
		await session.dispose();

		expect(mock.calls).toHaveLength(0);
		expect(refused).toBeInstanceOf(PromptDroppedError);
	});

	it("starts no turn for a triggerTurn aside sent after disposal began", async () => {
		const { session, mock } = createHarness();
		session.beginDispose();
		const sent = await session.sendCustomMessage(card("CARD_AFTER_DISPOSE"), {
			deliverAs: "aside",
			triggerTurn: true,
		});
		await session.dispose();

		expect(sent).toBe(false);
		expect(mock.calls).toHaveLength(0);
	});

	it("finishes a prompt admitted just before disposal began", async () => {
		const { session, mock } = createHarness();
		const prompting = session.prompt("PROMPT_BEFORE_DISPOSE", { throwOnDrop: true });
		session.beginDispose();
		expect(await prompting).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("PROMPT_BEFORE_DISPOSE");
	});

	it("finishes a custom prompt admitted just before disposal began", async () => {
		const { session, mock } = createHarness();
		const prompting = session.promptCustomMessage(card("CUSTOM_BEFORE_DISPOSE"), { throwOnDrop: true });
		session.beginDispose();
		expect(await prompting).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CUSTOM_BEFORE_DISPOSE");
	});

	it("gives a triggerTurn aside sent just before disposal began its one turn", async () => {
		const { session, mock } = createHarness();
		const sending = session.sendCustomMessage(card("CARD_BEFORE_DISPOSE"), { deliverAs: "aside", triggerTurn: true });
		session.beginDispose();
		expect(await sending).toBe(true);
		await session.dispose();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("CARD_BEFORE_DISPOSE");
	});

	it("takes a prompt made once its dispose has ended, as a host that runs the session again does", async () => {
		const { session, mock } = createHarness();
		await session.dispose();
		expect(await session.prompt("PROMPT_AFTER_DISPOSE_ENDED", { throwOnDrop: true })).toBe(true);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(JSON.stringify(mock.calls[0]!.context.messages)).toContain("PROMPT_AFTER_DISPOSE_ENDED");
	});
});
