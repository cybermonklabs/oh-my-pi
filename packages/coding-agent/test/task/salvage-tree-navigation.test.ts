/**
 * The last activity a cancelled drive reports, through a real file-backed SDK session whose own prompt moves the
 * session's tree. The salvage reads the session's newest reply when the drive is cancelled, and a tree navigation in
 * the drive's prompt (here an extension's `before_agent_start` handler, which runs inside the real prompt before any
 * model request) makes an older reply the newest one again: the reply the drive began with, an earlier task's reply
 * on the drive's branch, an earlier task's reply on another branch, or a cut copy of one (`keepPart`), which a new
 * object with another stop reason carries. None of them is this drive's activity, and the
 * drive sends no request, so it has none to report. While the salvage took the session's newest reply unbounded, it
 * reported the earlier task's reply as the drive's own: `[cancelled after 0 req, 0 tok — last activity: "…"]`.
 *
 * The control keeps what the salvage is for: the same session, a prompt that leaves a half-written reply of its own
 * with no `message_end`, as an abort does, still reports that reply's text.
 *
 * Another writer's reply can also join the tree with no reload: an ordinary append takes in the entries another
 * writer added to the session file. A navigation to such a reply is not this drive's activity either.
 */
import * as fs from "node:fs";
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
/** Text the drive's own prompt left half-written before it was cancelled: its own, and its to salvage. */
const OWN_PARTIAL_TEXT = "TEXT this drive's own run left unfinished when it was cancelled";
/** Text of the reply another writer added to the session file while the drive's prompt ran. */
const OTHER_WRITER_TEXT = "TEXT of the reply another writer added to the session file";

const baseAgent: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	source: "bundled",
};

/** Each reply its own millisecond: no two replies share the provenance a copy keeps (timestamp, provider, model). */
let replyClock = Date.now();

/** A reply of `session`'s model, as an earlier task's run ended with it. */
function reply(session: AgentSession, stopReason: AssistantMessage["stopReason"], text: string): AssistantMessage {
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

/** What the drive's prompt does inside its real `before_agent_start`, before any model request. */
type InPrompt =
	| { navigateTo: "first" | "second"; keepPart?: number }
	| { leavesPartialReply: true }
	| { navigateToOtherWritersReply: true };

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

	/**
	 * A real session that holds two earlier tasks' replies, the second the newest, the first on the drive's branch or
	 * on a branch of its own; a drive of it whose prompt does `inPrompt` and is cancelled before it sends anything.
	 */
	async function driveCancelledInPrompt(branch: "the drive's" | "another", inPrompt: InPrompt) {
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
								if (!session) throw new Error("Expected the session");
								if ("navigateTo" in inPrompt) {
									const destination = inPrompt.navigateTo === "first" ? entries.first : entries.second;
									if (!destination) throw new Error("Expected the session's replies");
									const navigation = await session.navigateTree(
										destination,
										inPrompt.keepPart === undefined ? {} : { keepPart: inPrompt.keepPart },
									);
									if (navigation.cancelled) throw new Error("Expected the navigation to complete");
								} else if ("navigateToOtherWritersReply" in inPrompt) {
									// Another writer appends its reply to the session file; this manager's next append
									// takes it in, as a branch of its own, with no reload.
									const file = manager.getSessionFile();
									if (!file) throw new Error("Expected the session file");
									const theirs = {
										type: "message",
										id: "aaaaaaaa",
										parentId: manager.getLeafId(),
										timestamp: new Date().toISOString(),
										message: reply(session, "stop", OTHER_WRITER_TEXT),
									};
									fs.appendFileSync(file, `${JSON.stringify(theirs)}\n`);
									manager.appendCustomEntry("in-prompt", {});
									await manager.flush();
									const navigation = await session.navigateTree(theirs.id, {});
									if (navigation.cancelled) throw new Error("Expected the navigation to complete");
								} else {
									// A reply the monitor never receives: in the transcript with no `message_end`.
									session.agent.appendMessage(reply(session, "aborted", OWN_PARTIAL_TEXT));
								}
								seen = textOf(session.getLastAssistantMessage());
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
			if (branch === "another") manager.resetLeaf();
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
			const began = textOf(session.getLastAssistantMessage());

			const result = await drive(session, cancel.signal);

			const output = String(result.output ?? "");
			const everything = `${result.error ?? ""}\n${result.stderr}\n${output}`;
			return {
				began,
				calls,
				requests,
				seen,
				failure,
				exitCode: result.exitCode,
				lastActivity: output.includes("last activity:"),
				own: output.includes(OWN_PARTIAL_TEXT),
				first: everything.includes(FIRST_TASK_TEXT),
				second: everything.includes(SECOND_TASK_TEXT),
				otherWriter: everything.includes(OTHER_WRITER_TEXT),
			};
		} finally {
			await session?.dispose();
			await manager.close();
			authStorage.close();
		}
	}

	it("salvages the partial text its own cancelled run left behind", async () => {
		// The salvage reads the session because this text reaches a reader through the session alone: an abort cuts the
		// turn off before its `message_end`. The replies the session held when the drive began stay refused.
		expect(await driveCancelledInPrompt("the drive's", { leavesPartialReply: true })).toEqual({
			began: SECOND_TASK_TEXT,
			calls: 1,
			requests: 0,
			seen: OWN_PARTIAL_TEXT,
			failure: "",
			exitCode: 1,
			lastActivity: true,
			own: true,
			first: false,
			second: false,
			otherWriter: false,
		});
	}, 30_000);

	for (const target of [
		{ name: "the reply it began with", branch: "the drive's", to: "second" },
		{ name: "an earlier task's reply on its branch", branch: "the drive's", to: "first" },
		{ name: "an earlier task's reply on another branch", branch: "another", to: "first" },
		// The copy ends on `stop`, where the reply it was cut from ended on `length`.
		{ name: "a cut copy of the reply it began with", branch: "the drive's", to: "second", keepPart: 0 },
	] as const) {
		it(`salvages nothing when an extension navigates its real prompt to ${target.name}`, async () => {
			const keepPart = "keepPart" in target ? target.keepPart : undefined;
			expect(await driveCancelledInPrompt(target.branch, { navigateTo: target.to, keepPart })).toEqual({
				began: SECOND_TASK_TEXT,
				calls: 1,
				requests: 0,
				seen: target.to === "first" ? FIRST_TASK_TEXT : SECOND_TASK_TEXT,
				failure: "",
				exitCode: 1,
				lastActivity: false,
				own: false,
				first: false,
				second: false,
				otherWriter: false,
			});
		}, 30_000);
	}

	it("salvages nothing when its real prompt navigates to a reply another writer added to the session file", async () => {
		// The append takes the reply in under the same session file and load revision: only the new list the
		// manager then holds its entries in tells the boundary that its listing is behind.
		expect(await driveCancelledInPrompt("the drive's", { navigateToOtherWritersReply: true })).toEqual({
			began: SECOND_TASK_TEXT,
			calls: 1,
			requests: 0,
			seen: OTHER_WRITER_TEXT,
			failure: "",
			exitCode: 1,
			lastActivity: false,
			own: false,
			first: false,
			second: false,
			otherWriter: false,
		});
	}, 30_000);
});
