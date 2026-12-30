/**
 * The last activity a cancelled drive reports, through a real file-backed SDK session whose own prompt moves the
 * session's tree. The salvage reads the session's newest run reply when the drive is cancelled, and a tree
 * navigation in the drive's prompt (here an extension's `before_agent_start` handler, which runs inside the real
 * prompt before any model request) makes an older reply the newest one again: the reply the drive began with, an
 * earlier task's reply on the drive's branch, or an earlier task's reply on another branch. None of them is this
 * drive's activity, and the drive sends no request, so it has none to report. While the salvage refused only the
 * reply the session's reader answered with when the drive began, it reported the earlier task's reply as the
 * drive's own: `[cancelled after 0 req, 0 tok — last activity: "…"]`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadExtensionsResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const AGENT_ID = "salvage-tree-navigation";
/** The replies two earlier tasks' runs ended with, the second the newest when the drive begins. */
const FIRST_TASK_TEXT = "TEXT of the reply the first of two earlier tasks ended with";
const SECOND_TASK_TEXT = "TEXT of the reply the second of two earlier tasks ended with";

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

/** Each reply its own millisecond: no two replies share the identity a reply is told apart by (`sessionMessagePersistenceKey`). */
let replyClock = Date.now();

/** A reply of `session`'s model, as an earlier task's run ended with it. */
function reply(session: AgentSession, stopReason: "stop" | "length", text: string): AssistantMessage {
	const model = session.model;
	if (!model) throw new Error("Expected the session to have a model");
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: ++replyClock,
	};
}

/** The text blocks of `message`, joined: what a reader of a reply's content would surface. */
function textOf(message: AssistantMessage | undefined): string {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content
		.map(block => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
		.filter(Boolean)
		.join("\n");
}

describe("a cancelled drive's last activity after its prompt moved the session's tree", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-salvage-tree-navigation-");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		tempDir.removeSync();
	});

	/** Drives `session` as the executor's subagent, registering its ref as the SDK does. */
	const drive = (session: AgentSession, signal: AbortSignal) => {
		session.sessionManager.getArtifactsDir = () => tempDir.path();
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			AgentRegistry.global().register({
				id: AGENT_ID,
				displayName: AGENT_ID,
				kind: "sub",
				session,
				status: "running",
			});
			return {
				session,
				extensionsResult: {} as unknown as LoadExtensionsResult,
				setToolUIContext: () => {},
				eventBus: new EventBus(),
			} as CreateAgentSessionResult;
		});
		return runSubprocess({
			cwd: tempDir.path(),
			artifactsDir: tempDir.path(),
			agent: baseAgent,
			task: "do the work",
			index: 0,
			id: AGENT_ID,
			signal,
		});
	};

	for (const target of [
		{ name: "the reply it began with", branch: "the drive's", to: "second" },
		{ name: "an earlier task's reply on its branch", branch: "the drive's", to: "first" },
		{ name: "an earlier task's reply on another branch", branch: "another", to: "first" },
	] as const) {
		it(`salvages nothing when an extension navigates its real prompt to ${target.name}`, async () => {
			const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
			authStorage.keys.setRuntime("anthropic", "test-key");
			const manager = SessionManager.create(tempDir.path(), tempDir.join("sessions"), new FileSessionStorage());
			const cancel = new AbortController();
			const entries: { first?: string; second?: string } = {};
			let session: AgentSession | undefined;
			let calls = 0;
			let requests = 0;
			let seen = "";
			let failure = "";
			try {
				await manager.ensureOnDisk();
				manager.appendSessionInit({ systemPrompt: ["binding prompt"], task: "binding task", tools: ["read"] });
				manager.appendMessage({ role: "user", content: "the first task", timestamp: Date.now() });
				await manager.flush();
				({ session } = await sdkModule.createAgentSession({
					cwd: tempDir.path(),
					agentDir: tempDir.path(),
					authStorage,
					modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
					sessionManager: manager,
					settings: Settings.isolated({ "compaction.enabled": false }),
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					enableMCP: false,
					enableLsp: false,
					skipPythonPreflight: true,
					extensions: [
						pi => {
							// Inside the drive's real prompt, before its first model request.
							pi.on("before_agent_start", async () => {
								calls++;
								try {
									const destination = target.to === "first" ? entries.first : entries.second;
									if (!session || !destination) throw new Error("Expected the session and its replies");
									const navigation = await session.navigateTree(destination);
									if (navigation.cancelled) throw new Error("Expected the navigation to complete");
									seen = textOf(session.getLastAssistantMessage({ runsOnly: true }));
								} catch (error) {
									failure = String(error);
								} finally {
									cancel.abort();
								}
							});
						},
					],
				}));
				entries.first = manager.appendMessage(reply(session, "stop", FIRST_TASK_TEXT));
				if (target.branch === "another") manager.resetLeaf();
				manager.appendMessage({ role: "user", content: "the second task", timestamp: Date.now() });
				entries.second = manager.appendMessage(reply(session, "length", SECOND_TASK_TEXT));
				// An entry after both replies, so a navigation to either moves the leaf and rebuilds.
				manager.appendCustomEntry("after-both-tasks", {});
				await manager.flush();
				session.replaceMessagesFromSessionContext(session.buildDisplaySessionContext().messages);
				session.agent.streamFn = () => {
					requests++;
					throw new Error("The drive sent a model request");
				};
				const began = textOf(session.getLastAssistantMessage({ runsOnly: true }));

				const result = await drive(session, cancel.signal);

				const everything = `${result.error ?? ""}\n${result.stderr}\n${result.output ?? ""}`;
				expect({
					began,
					calls,
					requests,
					seen,
					failure,
					exitCode: result.exitCode,
					lastActivity: String(result.output ?? "").includes("last activity:"),
					first: everything.includes(FIRST_TASK_TEXT),
					second: everything.includes(SECOND_TASK_TEXT),
				}).toEqual({
					began: SECOND_TASK_TEXT,
					calls: 1,
					requests: 0,
					seen: target.to === "first" ? FIRST_TASK_TEXT : SECOND_TASK_TEXT,
					failure: "",
					exitCode: 1,
					lastActivity: false,
					first: false,
					second: false,
				});
			} finally {
				await session?.dispose();
				await manager.close();
				authStorage.close();
			}
		}, 30_000);
	}
});
