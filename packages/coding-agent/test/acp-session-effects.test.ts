import { afterAll, describe, expect, it } from "bun:test";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { redactSensitiveCredentials } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import type { AcpSessionHandle } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionResult, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionDisposeOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { turnAbortKind } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, PromptRequest } from "@oh-my-pi/pi-utils/acp";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);
const GITHUB_TOKEN = `ghp_${"aB1".repeat(12)}`;
const API = "test-acp-session-redaction";
const model = buildModel({
	id: "acp-session-redaction",
	name: "ACP session redaction",
	api: API,
	provider: "managed-primary",
	baseUrl: "http://127.0.0.1:8080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32_768,
	maxTokens: 1024,
} as ModelSpec<Api>) as Model<Api>;
authStorage.keys.setRuntime(model.provider, "test-key");

afterAll(() => {
	clearCustomApis();
	authStorage.close();
});

/**
 * `omp acp`'s session factory over the isolated launch settings of `dir`, which is also the
 * agent and session directory, and the cleanup its persisted settings and agent storage need.
 */
async function isolatedAcpFactory(dir: TempDir) {
	const launchSettings = await Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.join("agent") });
	const factory = createAcpSessionFactory({
		baseOptions: {
			agentDir: dir.join("agent"),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableLsp: false,
			skipPythonPreflight: true,
		},
		settings: launchSettings,
		sessionDir: dir.join("sessions"),
		authStorage,
		modelRegistry,
		parsedArgs: { invalidFlagValues: [] },
		rawArgs: [],
		createSession: createAgentSession,
	});
	const cleanup = () => {
		launchSettings.cancelPendingSaves();
		// The persisted instance opened agent storage under the temp dir removed below.
		AgentStorage.close();
	};
	return { launchSettings, factory, cleanup };
}

/** An `AcpAgent` over a client that ignores its updates, recording every session `factory` creates for it. */
function recordingAcpAgent(
	factory: (cwd: string, options?: { interactivePrompts?: boolean }) => Promise<AcpSessionHandle>,
) {
	const sessions: AgentSession[] = [];
	const connection = {
		sessionUpdate: async () => {},
		extNotification: async () => {},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const acp = new AcpAgent(connection, async (cwd, options) => {
		const created = await factory(cwd, options);
		sessions.push(created.session);
		return created;
	});
	return { acp, sessions };
}

// An ACP client keeps several `session/new` sessions alive at once, each possibly for a
// different workspace. Each session's outbound requests must be credential-redacted per its
// own project's `secrets.enabled`, whichever session currently holds process-wide effects.
describe("concurrent ACP sessions", () => {
	it("redact each session's requests per its own project's secrets.enabled", async () => {
		using launchDir = TempDir.createSync("pi-acp-effects-launch-");
		using projectDir = TempDir.createSync("pi-acp-effects-project-");
		using offDir = TempDir.createSync("pi-acp-effects-off-");
		await Bun.write(projectDir.join(".omp/config.yml"), "secrets:\n  enabled: true\n");
		await Bun.write(offDir.join(".omp/config.yml"), '"secrets.enabled": false\n');
		// What the provider's credential-redaction pass does to a token in each request it builds.
		const requests: Array<{ context: string; credential: string }> = [];
		registerCustomApi(API, (_model, context) => {
			requests.push({
				context: JSON.stringify(context.messages),
				credential: redactSensitiveCredentials(GITHUB_TOKEN),
			});
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = createAssistantMessage("ok");
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const credentialSentBy = (marker: string) =>
			requests.find(request => request.context.includes(marker))?.credential;
		const { launchSettings, factory, cleanup } = await isolatedAcpFactory(launchDir);
		// `omp acp` binds its launch settings the way `Settings.init` does.
		const releaseLaunch = bindEffects(launchSettings);
		const sessions: AgentSession[] = [];
		try {
			const redacting = (await factory(projectDir.path())).session;
			sessions.push(redacting);
			const plain = (await factory(launchDir.path())).session;
			sessions.push(plain);
			const off = (await factory(offDir.path())).session;
			sessions.push(off);

			expect(cfgSecretsEnabled.get(redacting.settings)).toBe("on");
			expect(cfgSecretsEnabled.get(plain.settings)).toBe("auto");
			expect(cfgSecretsEnabled.get(off.settings)).toBe("off");

			// The off session opened last and holds process-wide effects, yet each
			// provider request follows the settings of the session that sent it.
			expect(redactSensitiveCredentials(GITHUB_TOKEN)).toBe(GITHUB_TOKEN);
			await redacting.sendUserMessage("from the secrets project");
			await plain.sendUserMessage("from the launch cwd");
			await off.sendUserMessage("from the off project");
			expect(credentialSentBy("from the secrets project")).toBe("[github_token_redacted]");
			expect(credentialSentBy("from the launch cwd")).toBe(GITHUB_TOKEN);
			expect(credentialSentBy("from the off project")).toBe(GITHUB_TOKEN);

			// Process-wide effects follow the remaining session's project, then the launch settings.
			await off.dispose();
			await plain.dispose();
			expect(redactSensitiveCredentials(GITHUB_TOKEN)).toBe("[github_token_redacted]");
			await redacting.dispose();
			expect(redactSensitiveCredentials(GITHUB_TOKEN)).toBe(GITHUB_TOKEN);
		} finally {
			for (const session of sessions.reverse()) {
				if (!session.isDisposed) await session.dispose();
			}
			releaseLaunch();
			cleanup();
		}
	});
});

<<<<<<< HEAD
// An `omp acp` server can run for days. Each `session/new` reads rule files from disk.
// Rule bytes from the first session in the process must never leak into a later one.
describe("ACP session/new rule discovery", () => {
	it("gives a session created after a rule edit the edited rule", async () => {
		using launchDir = TempDir.createSync("pi-acp-fresh-rules-");
		const agentDir = launchDir.join("agent");
		const writeRule = (condition: string) =>
			Bun.write(
				launchDir.join("agent/rules/acp-fresh-rule.md"),
				`---\ncondition: "${condition}"\n---\nKeep the marker out of replies.\n`,
			);
		const ruleCondition = (session: AgentSession) =>
			session.ttsrManager?.getRules().find(rule => rule.name === "acp-fresh-rule")?.condition;
		await writeRule("before-edit-marker");
		const launchSettings = await Settings.loadIsolated({ cwd: launchDir.path(), agentDir });
		const releaseLaunch = bindEffects(launchSettings);
		const factory = createAcpSessionFactory({
			baseOptions: {
				agentDir,
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				// `rules` unset so each session discovers them from disk.
				enableLsp: false,
				skipPythonPreflight: true,
			},
			settings: launchSettings,
			sessionDir: launchDir.join("sessions"),
			authStorage,
			modelRegistry,
			parsedArgs: { invalidFlagValues: [] },
			rawArgs: [],
			createSession: createAgentSession,
		});
		const sessions: AgentSession[] = [];
		try {
			const first = (await factory(launchDir.path())).session;
			sessions.push(first);
			expect(ruleCondition(first)).toEqual(["before-edit-marker"]);

			await writeRule("after-edit-marker");
			const second = (await factory(launchDir.path())).session;
			sessions.push(second);
			expect(ruleCondition(second)).toEqual(["after-edit-marker"]);
		} finally {
			for (const session of sessions.reverse()) {
				if (!session.isDisposed) await session.dispose();
			}
			releaseLaunch();
			launchSettings.cancelPendingSaves();
			// The sessions opened agent storage under the temp dir removed below.
			AgentStorage.close();
		}
	});
||||||| 571236a1085b
=======
describe("an ACP session the factory rejects", () => {
	it("stops its jobs, since the server goes on serving its other sessions", async () => {
		// If this regresses to a bare dispose, a rejected `session/new` (a bad flag value, an unknown tool) counts as the
		// process exit (`sdk.ts`): it tears down the agent lifecycle the server's other sessions use, so their subagents
		// are released and their jobs cut off, and it drops the tiny-model and embedding connections their requests use.
		using dir = TempDir.createSync("@pi-acp-session-rejected-");
		const settings = Settings.isolated();
		const disposals: Array<AgentSessionDisposeOptions | undefined> = [];
		const rejectedSession = {
			extensionRunner: undefined,
			model: undefined,
			getAllToolNames: () => ["read"],
			dispose: async (options?: AgentSessionDisposeOptions) => {
				disposals.push(options);
			},
		};
		const factoryFor = (parsedArgs: { invalidFlagValues: string[]; tools?: string[] }) =>
			createAcpSessionFactory({
				baseOptions: {},
				settings,
				sessionDir: dir.join("sessions"),
				authStorage,
				modelRegistry,
				parsedArgs,
				rawArgs: [],
				createSession: async () => ({ session: rejectedSession }) as unknown as CreateAgentSessionResult,
			});

		await expect(factoryFor({ invalidFlagValues: ["--bad needs a value"] })(dir.path())).rejects.toThrow(
			"--bad needs a value",
		);
		await expect(factoryFor({ invalidFlagValues: [], tools: ["no-such-tool"] })(dir.path())).rejects.toThrow(
			"no-such-tool",
		);
		expect(disposals).toEqual([{ ownedJobsEnd: "stop" }, { ownedJobsEnd: "stop" }]);
	});
});

describe("an ACP session/close", () => {
	it("stops a job the closed session still runs, since the server goes on serving its other sessions", async () => {
		// If this regresses, `session/close` aborts the session's running jobs with the job manager's shutdown reason, as
		// the server's exit does: the task executor reads it as a process exit, records one for the job's subagent that
		// did not happen, and `omp --restore` relaunches its turn.
		using dir = TempDir.createSync("@pi-acp-session-close-");
		const { factory, cleanup } = await isolatedAcpFactory(dir);
		const { acp, sessions } = recordingAcpAgent(factory);
		try {
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
			const session = sessions[0];
			const manager = session?.asyncJobManager;
			const ownerId = session?.getAgentId();
			if (!session || !manager || !ownerId) throw new Error("Expected a live ACP session with its own job manager");
			// A background job of the session (its `task` subagent, an eval `agent()` handle) still running at the close.
			const abortReason = Promise.withResolvers<unknown>();
			manager.register(
				"task",
				"background work",
				({ signal }) => {
					const ended = Promise.withResolvers<string>();
					signal.addEventListener(
						"abort",
						() => {
							abortReason.resolve(signal.reason);
							ended.resolve("ended");
						},
						{ once: true },
					);
					return ended.promise;
				},
				{ ownerId },
			);

			await acp.closeSession({ sessionId });

			expect(session.isDisposed).toBe(true);
			// `turnAbortKind` reads the shutdown symbol as a stop too, so the reason must not be the shutdown's.
			const reason = await abortReason.promise;
			expect(reason).not.toBe(ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
			expect(turnAbortKind(reason)).toBe("stop");
		} finally {
			await acp.dispose();
			cleanup();
		}
	});

	it("ends only the closed session's subagents, leaving another session's subagents and the agent lifecycle", async () => {
		// If this regresses, closing one ACP session tears the process-global agent lifecycle down as the server's exit
		// does: it releases the subagents of the other sessions the server goes on serving, so a message to one fails
		// with "Unknown agent", and drops the lifecycle their revives run on.
		using dir = TempDir.createSync("@pi-acp-session-close-others-");
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		const { factory, cleanup } = await isolatedAcpFactory(dir);
		const { acp, sessions } = recordingAcpAgent(factory);
		try {
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const closed = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
			await acp.newSession({ cwd: dir.path(), mcpServers: [] });
			const closedOwner = sessions[0]?.getAgentId();
			const keptOwner = sessions[1]?.getAgentId();
			if (!closedOwner || !keptOwner) throw new Error("Expected two live ACP sessions with their own agent ids");
			const registry = AgentRegistry.global();
			const lifecycle = AgentLifecycleManager.global();
			// An idle keep-alive subagent of each session, adopted by the agent lifecycle, as a finished `task` run leaves it.
			const idleSubagentOf = (owner: string) => {
				let disposals = 0;
				const session = {
					dispose: async () => {
						disposals++;
					},
				} as unknown as AgentSession;
				const ref = registry.register({
					id: `${owner}-Sub`,
					displayName: "task",
					kind: "sub",
					parentId: owner,
					session,
					status: "idle",
				});
				lifecycle.adopt(ref.id, { idleTtlMs: 0 }, ref);
				return { ref, session, disposals: () => disposals };
			};
			const closedSub = idleSubagentOf(closedOwner);
			const keptSub = idleSubagentOf(keptOwner);

			await acp.closeSession({ sessionId: closed.sessionId });

			expect(registry.get(keptSub.ref.id)).toBe(keptSub.ref);
			expect(keptSub.disposals()).toBe(0);
			expect(AgentLifecycleManager.global()).toBe(lifecycle);
			expect(lifecycle.has(keptSub.ref.id, keptSub.ref)).toBe(true);
			expect(await lifecycle.ensureLive(keptSub.ref.id)).toBe(keptSub.session);
			expect(registry.get(closedSub.ref.id)).toBeUndefined();
			expect(closedSub.disposals()).toBe(1);
		} finally {
			await acp.dispose();
			cleanup();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	});
});

describe("an ACP prompt the session drops", () => {
	it("settles its session/prompt request, and the next one, when the session is disposing", async () => {
		// If this regresses, ACP reads the drop's `true` as a turn that will end with an `agent_end`, none comes, and
		// the request holds the session's prompt slot forever: every later `session/prompt` queues behind it.
		using dir = TempDir.createSync("@pi-acp-dropped-prompt-");
		registerCustomApi(API, () => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = createAssistantMessage("ok");
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const { factory, cleanup } = await isolatedAcpFactory(dir);
		const { acp, sessions } = recordingAcpAgent(factory);
		try {
			await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await acp.newSession({ cwd: dir.path(), mcpServers: [] });
			const session = sessions[0];
			if (!session) throw new Error("Expected a live ACP session");
			session.beginDispose();
			// A request still holding the slot never settles: the test then fails on its timeout.
			await expect(
				acp.prompt({ sessionId, prompt: [{ type: "text", text: "dropped while disposing" }] } as PromptRequest),
			).rejects.toThrow("Prompt dropped before provider dispatch.");
			await expect(
				acp.prompt({ sessionId, prompt: [{ type: "text", text: "next after the drop" }] } as PromptRequest),
			).rejects.toThrow("Prompt dropped before provider dispatch.");
		} finally {
			await acp.dispose();
			cleanup();
		}
	}, 30_000);
>>>>>>> 899836acd5f0
});
