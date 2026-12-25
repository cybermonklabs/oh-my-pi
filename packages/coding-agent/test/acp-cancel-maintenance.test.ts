import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getConfigRootDir, removeWithRetries, setAgentDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
	setAgentDir(originalAgentDir ?? path.join(getConfigRootDir(), "agent"));
	if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
	resetSettingsForTest();
	closeSessionIndex();
});

// ACP `session/cancel` stops a compaction or handoff the SDK (or an extension) started while no prompt turn runs and
// nothing streams: a real session whose pass waits on the read of the entries before its newest compaction's cut, a
// read that never ends, so only a cancel ends the pass.
describe("ACP session/cancel and a manual pass no prompt turn owns", () => {
	it.each(["compact", "handoff"] as const)(
		"stops an SDK %s waiting on its history read; nothing is appended and the session is free",
		async verb => {
			const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-cancel-maintenance-"));
			const agentDir = path.join(tempDir, "agent");
			await fs.promises.mkdir(agentDir, { recursive: true });
			setAgentDir(agentDir);
			await Settings.init({ agentDir, inMemory: true });
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("anthropic", "test-key");
			let session: AgentSession | undefined;
			try {
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
				const sessionManager = SessionManager.inMemory(tempDir);
				sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: 1 });
				sessionManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "seed response" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop",
					usage: {
						input: 16,
						output: 8,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 24,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 2,
				});
				let appended = 0;
				const appendCompaction = sessionManager.appendCompaction.bind(sessionManager);
				sessionManager.appendCompaction = (...args) => {
					appended++;
					return appendCompaction(...args);
				};
				const mock = createMockModel({ handler: { content: ["doc"] } });
				const agentCore = new Agent({
					getApiKey: () => "test-key",
					initialState: { model, systemPrompt: ["Test"], tools: [] },
					streamFn: mock.stream,
				});
				session = new AgentSession({
					agent: agentCore,
					sessionManager,
					settings: Settings.isolated({ "compaction.enabled": false }),
					modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml")),
				});
				const connection = {
					sessionUpdate: async () => {},
					signal: new AbortController().signal,
					closed: Promise.withResolvers<void>().promise,
				} as unknown as AgentSideConnection;
				const acpSession = session;
				const agent = new AcpAgent(connection, async () => acpSession);
				const created = await withTimeout(
					agent.newSession({ cwd: tempDir, mcpServers: [] }),
					10_000,
					"session/new did not answer",
				);

				// From here the entries before the newest compaction's cut are not loaded, and reading them never ends.
				const readEntered = Promise.withResolvers<void>();
				sessionManager.isHistoryLoaded = () => false;
				sessionManager.loadHistory = () => {
					readEntered.resolve();
					return new Promise<void>(() => {});
				};
				const ended = rejectionOf(verb === "compact" ? session.compact() : session.handoff());
				await withTimeout(readEntered.promise, 10_000, `the SDK ${verb} did not reach its history read`);
				expect({ streaming: session.isStreaming, held: session.currentManualPass?.initiator }).toEqual({
					streaming: false,
					held: "sdk",
				});

				await withTimeout(agent.cancel({ sessionId: created.sessionId }), 10_000, "session/cancel did not return");
				const error = await withTimeout(ended, 10_000, `session/cancel did not stop the SDK ${verb}`);

				expect({
					cancellation:
						verb === "compact"
							? error instanceof CompactionCancelledError && error.cause === USER_INTERRUPT_LABEL
							: error instanceof Error && error.message === USER_INTERRUPT_LABEL,
					held: session.currentManualPass,
					appended,
				}).toEqual({ cancellation: true, held: undefined, appended: 0 });
			} finally {
				await session?.dispose();
				authStorage.close();
				await removeWithRetries(tempDir);
			}
		},
		30_000,
	);
});
