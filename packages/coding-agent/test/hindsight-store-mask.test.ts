/**
 * A session whose store masks secrets (`secrets.maskSessionStore`) must not send them to Hindsight
 * either: the backend builds the session's Hindsight state over a real session manager whose
 * store mask holds one value, and a turn holds it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { lookup as lookupSetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import type { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const SECRET = "hs-store-secret-7f3a9c2e1b5d4a60";

/** Settings as a settings file gives them: each one the registry does not accept is left out. */
function hindsightSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const requested: Record<string, unknown> = {
		"memory.backend": "hindsight",
		"hindsight.apiUrl": "http://localhost:8888",
		"hindsight.scoping": "global",
		"hindsight.autoRecall": false,
		"hindsight.autoRetain": true,
		"hindsight.retainMode": "append",
		"hindsight.retainEveryNTurns": 1,
		"hindsight.retainOverlapTurns": 0,
		"hindsight.mentalModelsEnabled": false,
		...overrides,
	};
	const accepted: Record<string, unknown> = {};
	for (const [id, value] of Object.entries(requested)) {
		if (lookupSetting(id)?.accepts(value)) accepted[id] = value;
	}
	return Settings.isolated(accepted);
}

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("Hindsight retains under a session store mask", () => {
	let dir: TempDir;
	let originalAgentDir: string;
	let sessionManager: SessionManager | undefined;
	let state: HindsightSessionState | undefined;
	let retained: string[];

	beforeEach(() => {
		dir = TempDir.createSync("@hindsight-store-mask-");
		originalAgentDir = getAgentDir();
		setAgentDir(dir.join("agent"));
		resetSettingsForTest();
		retained = [];
		vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
		vi.spyOn(HindsightApi.prototype, "retain").mockImplementation(async (_bankId, content, options) => {
			const { signal: _signal, ...sent } = options ?? {};
			retained.push(`${content}\n${JSON.stringify(sent)}`);
			return {};
		});
		// The append mode reads the bank's config and its writes' operations.
		for (const [method, answer] of [
			["getBankConfig", { config: { store_document_text: true } }],
			["getOperation", { status: "completed" }],
		] as const) {
			if (method in HindsightApi.prototype)
				vi.spyOn(HindsightApi.prototype, method).mockResolvedValue(answer as never);
		}
		// The store's mask holds SECRET alone, as an environment value would.
		const masker = new storeMask.SessionStoreMasker({
			env: () => ({ HS_TEST_API_TOKEN: SECRET }),
			agentDir: dir.path(),
		});
		vi.spyOn(storeMask, "processSessionStoreMasker").mockImplementation(() => masker);
	});

	afterEach(async () => {
		state?.dispose();
		state = undefined;
		await sessionManager?.close();
		sessionManager = undefined;
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		dir.removeSync();
	});

	for (const mode of ["append", "full-session", "last-turn"] as const) {
		it(`keeps a value the session store masks out of every ${mode} retain body`, async () => {
			const manager = SessionManager.create(dir.path(), dir.join("sessions"));
			sessionManager = manager;
			manager.setStoreMasking({ enabled: () => true, agentDir: dir.path() });
			expect(manager.storeMask()?.maskText(`a ${SECRET} b`)).not.toContain(SECRET);

			const settings = hindsightSettings({ "hindsight.retainMode": mode });
			// A mode the registry rejects falls back to the default: the case would test another mode.
			expect(loadHindsightConfig(settings).retainMode).toBe(mode);
			const listeners = new Set<(event: AgentSessionEvent) => void>();
			let installed: HindsightSessionState | undefined;
			const session = {
				sessionId: manager.getSessionId(),
				memoryEnabled: true,
				settings,
				sessionManager: manager,
				subscribe(listener: (event: AgentSessionEvent) => void) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				proposeHeadRefresh: async () => {},
				forceHeadFold: async () => {},
				emitNotice: () => {},
				settleMemoryBackend: async () => {},
				isDisposed: false,
				addDisposer: () => {},
				getHindsightSessionState: () => installed,
				setHindsightSessionState(next: HindsightSessionState | undefined) {
					const previous = installed;
					installed = next;
					return previous;
				},
			};
			await hindsightBackend.start({
				session: session as never,
				settings,
				modelRegistry: {} as never,
				agentDir: dir.join("agent"),
				taskDepth: 0,
			} as never);
			state = installed;
			expect(state).toBeDefined();

			manager.appendMessage({ role: "user", content: `question one: use ${SECRET} here`, timestamp: Date.now() });
			manager.appendMessage(assistantMessage("reply to question one"));
			for (const listener of listeners) listener({ type: "agent_end", messages: [] });
			await state?.retainRemainingTurns();

			// The turn reached the bank, so an empty retain cannot pass this case.
			expect(retained.join("\n")).toContain("question one: use");
			for (const body of retained) expect(body).not.toContain(SECRET);
		});
	}
});
