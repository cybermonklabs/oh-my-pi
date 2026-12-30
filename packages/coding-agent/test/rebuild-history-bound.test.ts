/**
 * Contract: an in-place rebuild (a display setting change, compaction, `/shake`) with
 * `display.collapseCompacted` off draws the same bounded transcript as the resume replay: at most
 * `display.historyReplayMessages` stored messages from before the latest compaction's kept region,
 * from a turn's first entry, plus the collapsed transcript.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, transcriptText } from "./helpers/mode-terminal";

const OLD_TURNS = 30;
const KEPT_TURNS = 3;
const AFTER_TURNS = 2;
const BOUND = 10;
/** The bounded rebuild: BOUND stored messages, the kept turns, the compaction divider and the turns after it. */
const BOUNDED_MESSAGES = BOUND + 2 * KEPT_TURNS + 1 + 2 * AFTER_TURNS;

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

describe("rebuildChatFromMessages with compacted history inline", () => {
	let authStorage: AuthStorage | undefined;
	let mode: InteractiveMode | undefined;
	let session: AgentSession | undefined;
	let tempDir: TempDir | undefined;

	beforeAll(() => {
		initTheme();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		HistoryStorage.close();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/** An interactive mode over a stored session: old turns, the kept turns, a compaction that keeps them, newer turns. */
	async function open(historyReplayMessages: number): Promise<InteractiveMode> {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-rebuild-history-bound-");
		await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { "display.collapseCompacted": false, "display.historyReplayMessages": historyReplayMessages },
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		const manager = session.sessionManager;
		const turn = (label: string): string => {
			const id = manager.appendMessage({ role: "user", content: `${label}_PROMPT_END`, timestamp: Date.now() });
			manager.appendMessage(reply(`${label}_REPLY_END`));
			return id;
		};
		for (let index = 0; index < OLD_TURNS; index++) turn(`OLD_${index}`);
		const firstKept = turn("KEPT_0");
		for (let index = 1; index < KEPT_TURNS; index++) turn(`KEPT_${index}`);
		manager.appendCompaction("The older turns.", "compacted", firstKept, 1000);
		for (let index = 0; index < AFTER_TURNS; index++) turn(`AFTER_${index}`);
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		return mode;
	}

	it("draws the newest stored history and the collapsed transcript, not the whole history", async () => {
		const live = await open(BOUND);
		const render = vi.spyOn(live, "renderSessionContext");

		live.rebuildChatFromMessages();

		const messages = render.mock.calls.map(([context]) => context.messages);
		expect(messages.map(drawn => drawn.length)).toEqual([BOUNDED_MESSAGES]);
		expect(messages[0]![0]).toMatchObject({ role: "user", content: `OLD_${OLD_TURNS - BOUND / 2}_PROMPT_END` });
		const text = transcriptText(live.shell);
		for (const marker of [`OLD_${OLD_TURNS - BOUND / 2}_PROMPT_END`, "KEPT_0_PROMPT_END", "AFTER_1_REPLY_END"]) {
			expect(text).toContain(marker);
		}
		expect(text).not.toContain(`OLD_${OLD_TURNS - BOUND / 2 - 1}_REPLY_END`);
	});

	it("draws the whole history when display.historyReplayMessages is 0", async () => {
		const live = await open(0);
		const render = vi.spyOn(live, "renderSessionContext");

		live.rebuildChatFromMessages();

		const messages = render.mock.calls.map(([context]) => context.messages);
		expect(messages.map(drawn => drawn.length)).toEqual([2 * OLD_TURNS + BOUNDED_MESSAGES - BOUND]);
		expect(transcriptText(live.shell)).toContain("OLD_0_PROMPT_END");
	});
});
