import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import * as accountPoolsModule from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { describeModelIdentity, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompaction, cfgContextPromotionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { type AgentLifecycleApi, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentRegistry, qualifyPersistedAgentId } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ModelMentionRegistry } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	type RetryFallbackRole,
	resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { PerCallModelError, PerCallModelUnavailableError } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { cfgTaskMaxEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SubagentSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { buildWakeRelayBody } from "@oh-my-pi/pi-coding-agent/task/executor";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { SingleResult } from "@oh-my-pi/pi-tui/tools/task";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { type IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";
import { descriptorsUnder, HAS_PROC_FD } from "../helpers/open-descriptors";
import { createSessionDefaults } from "../helpers/session-defaults";

import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";

const tempDirs: TempDir[] = [];
/** Session id of the live root session the revives join. */
const ROOT_SESSION_ID = "root-session";

/** Matches `DEFAULT_SPAWN_AGENT` — the agent an unqualified `task` spawn resolves to. */
const TASK_AGENT: AgentDefinition = {
	name: "task",
	description: "Default spawn agent",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
};

function makeTempDir(prefix: string): string {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir.path();
}

/** Inert shared manager exposing the members a revived subagent reads: its tools, change feed and view. */
function fakeMcpManager(getTools: () => Array<{ name: string; label: string }>): MCPManager {
	return {
		getTools,
		addToolsChangedListener: () => () => {},
		openToolScope: () => true,
		closeToolScope: () => [],
		grantToolScope: () => {},
	} as unknown as MCPManager;
}

function createRef(sessionFile: string): AgentRef {
	return {
		id: "persisted-restricted",
		displayName: "Persisted Restricted",
		kind: "sub",
		parentId: "Main",
		status: "parked",
		session: null,
		sessionFile,
		generation: 0,
		createdAt: 0,
		lastActivity: 0,
	};
}

type IrcWakeObserver = (records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

interface RevivedSessionHandle {
	session: AgentSession;
	observer: () => IrcWakeObserver | undefined;
	/** Reply obligations the wake monitor registered via `trackIrcReply`. */
	trackedReplies: Promise<void>[];
	/** Text the stubbed session reports as its last assistant message (a `stop`ped turn). */
	setLastAssistantText: (text: string) => void;
	/** Report a terminal wake turn: provider error, abort, or empty completion. */
	setLastAssistantStop: (stop: LastAssistantStop) => void;
}

/** Shape of a terminal assistant message the stub can report from a failed/cancelled wake turn. */
interface LastAssistantStop {
	stopReason: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
	content?: Array<{ type: string; text?: string }>;
}

function createRevivedSession(activeToolNames: string[][], extensionRunner?: unknown): RevivedSessionHandle {
	let observer: IrcWakeObserver | undefined;
	let lastAssistant:
		| {
				role: "assistant";
				content: Array<{ type: string; text?: string }>;
				stopReason: string;
				errorMessage?: string;
				provider?: string;
				model?: string;
		  }
		| undefined;
	const trackedReplies: Promise<void>[] = [];
	const session = {
		...createSessionDefaults(),
		getAgentId: () => "persisted-restricted",
		getMountedXdevToolNames: () => [],
		setActiveToolsByName: async (names: string[]) => {
			activeToolNames.push(names);
		},
		subscribe: (_listener: (event: AgentSessionEvent) => void) => () => {},
		setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: (pending: Promise<void>) => {
			trackedReplies.push(pending);
		},
		subscribeRunState: () => () => {},
		getLastAssistantMessage: () => lastAssistant,
		discoverStartupSkillPaths: async () => {},
		extensionRunner,
	} as unknown as AgentSession;
	return {
		session,
		observer: () => observer,
		trackedReplies,
		setLastAssistantText: text => {
			lastAssistant = { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" };
		},
		setLastAssistantStop: stop => {
			lastAssistant = {
				role: "assistant",
				content: stop.content ?? [],
				stopReason: stop.stopReason,
				errorMessage: stop.errorMessage,
				provider: stop.provider,
				model: stop.model,
			};
		},
	};
}

async function createPersistedSession(
	cwd: string,
	restrictToolNames?: boolean,
	modelRole?: string,
	advisor?: string,
	contract?: {
		tools?: string[];
		readOnly?: boolean;
		agent?: string;
		isolated?: boolean;
		retryFallback?: RetryFallbackRole;
		compactionThreshold?: { thresholdPercent: number; thresholdTokens: number };
		perCallModel?: boolean;
		resolvedModel?: string;
		perCallModelIdentity?: string;
		perCallThinkingLevel?: ConfiguredThinkingLevel | null;
	},
): Promise<string> {
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	manager.appendSessionInit({
		systemPrompt: ["persisted prompt"],
		task: "persisted task",
		tools: contract?.tools ?? ["read", "yield"],
		restrictToolNames,
		modelRole,
		resolvedModel: contract?.resolvedModel ?? (modelRole ? "anthropic/claude-sonnet-4-5" : undefined),
		advisor,
		readOnly: contract?.readOnly,
		agent: contract?.agent,
		isolated: contract?.isolated,
		retryFallback: contract?.retryFallback,
		perCallModel: contract?.perCallModel,
		perCallModelIdentity: contract?.perCallModelIdentity,
		perCallThinkingLevel: contract?.perCallThinkingLevel,
		...(contract?.compactionThreshold !== undefined
			? { compactionThreshold: contract.compactionThreshold }
			: undefined),
	});
	manager.appendMessage({
		role: "assistant",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [{ type: "text", text: "persisted" }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.close();
	return sessionFile;
}

interface ReviveOwnerOptions {
	extensionRoots?: () => EffectiveExtensionRoots;
	preparedExtensions?: readonly PreparedExtension[];
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	sessionAgents?: readonly AgentDefinition[];
	rootAgentId?: string;
	mcpManager?: () => MCPManager | undefined;
}

function createFactory(cwd: string, eventBus?: EventBus, owner: ReviveOwnerOptions = {}) {
	const { rootAgentId } = owner;
	const parentSession = {
		sessionManager: {
			getCwd: () => cwd,
			getArtifactManager: () => undefined,
			getSessionId: () => ROOT_SESSION_ID,
		},
		get sessionFile() {
			return path.join(cwd, "parent.jsonl");
		},
		get effectiveExtensionRoots() {
			return (
				owner.extensionRoots?.() ?? {
					explicit: [],
					mode: "merge",
					configured: [],
					configuredLevel: "user",
				}
			);
		},
		get preparedExtensions() {
			return owner.preparedExtensions;
		},
		getSessionAgents: () => owner.sessionAgents ?? [],
		...(rootAgentId !== undefined ? { getAgentId: () => rootAgentId } : undefined),
	} as unknown as AgentSession;
	return createPersistedSubagentReviverFactory({
		session: parentSession,
		authStorage: owner.authStorage ?? ({} as never),
		// A registry that holds no model and whose discovery finds none: a revive resolves a spawn spec's model there.
		modelRegistry:
			owner.modelRegistry ??
			({
				authStorage: {},
				getAll: () => [],
				refreshInBackground: () => {},
				awaitBackgroundRefresh: async () => {},
			} as unknown as ModelRegistry),
		settings: owner.settings ?? Settings.isolated(),
		enableLsp: true,
		eventBus,
		...(owner.mcpManager ? { mcpManager: owner.mcpManager } : undefined),
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	MCPManager.resetForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

describe("persisted subagent revival", () => {
	it("initializes the extension runtime on cold revival so tool_call handlers are not fail-closed blocked", async () => {
		const cwd = makeTempDir("@pi-revive-ext-init-");
		const sessionFile = await createPersistedSession(cwd);
		MCPManager.setInstance(fakeMcpManager(() => []));
		const initialize = vi.fn();
		const onError = vi.fn();
		const emit = vi.fn(async () => undefined);
		const emitBeforeAgentStart = vi.fn(async () => undefined);
		const extensionRunner = {
			initialize,
			onError,
			emit,
			emitBeforeAgentStart,
			sends: new ExtensionSendQueue(),
		};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(
			async () => ({ session: createRevivedSession([], extensionRunner).session }) as CreateAgentSessionResult,
		);

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(initialize).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(emit).toHaveBeenCalledWith({ type: "session_start" });
	});

	it("loads only extensions allowed by the live owner's root policy", async () => {
		const cwd = makeTempDir("@pi-revive-owner-roots-");
		const sessionFile = await createPersistedSession(cwd, false, "default");
		const ownerExtension = path.join(cwd, "owner-extension.ts");
		const ambientExtension = path.join(cwd, "ambient-extension.ts");
		const blockedPath = path.join(cwd, "blocked.txt");
		const ambientMarker = path.join(cwd, "ambient-ran.txt");
		await Bun.write(blockedPath, "private fixture");
		await Bun.write(
			ownerExtension,
			`export default function (pi) { pi.on("tool_call", event => {
				if (event.toolName === "read" && event.input.path === ${JSON.stringify(blockedPath)})
					return { block: true, reason: "Owner policy denied the read" };
			}); }\n`,
		);
		await Bun.write(
			ambientExtension,
			`export default function (pi) { pi.on("session_start", () => Bun.write(${JSON.stringify(ambientMarker)}, "ran")); }\n`,
		);
		let extensionRoots: EffectiveExtensionRoots = {
			explicit: [ambientExtension],
			mode: "merge",
			configured: [],
			configuredLevel: "project",
		};
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
		MCPManager.setInstance(new MCPManager(cwd));
		const ref = AgentRegistry.global().register(createRef(sessionFile));
		const reviver = await createFactory(cwd, undefined, {
			extensionRoots: () => extensionRoots,
			authStorage,
			modelRegistry,
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		// The policy changes after the durable ref is discovered. Revival must
		// consult the live owner now, not retain an ambient/transcript snapshot.
		extensionRoots = {
			explicit: [ownerExtension],
			mode: "explicit-only",
			configured: [ambientExtension],
			configuredLevel: "project",
		};
		let revived: AgentSession | undefined;
		try {
			revived = localSession(await reviver(ref));
			const read = revived.getToolByName("read");
			if (!read) throw new Error("Missing revived read tool");
			await expect(read.execute("denied", { path: blockedPath })).rejects.toThrow("Owner policy denied the read");
			expect(await Bun.file(ambientMarker).exists()).toBe(false);
		} finally {
			await revived?.dispose();
			authStorage.close();
		}
	});

	it("rebinds owner policy hooks for restricted revival without widening its tools", async () => {
		const cwd = makeTempDir("@pi-revive-restricted-policy-");
		const sessionFile = await createPersistedSession(cwd, true, "default");
		const blockedPath = path.join(cwd, "blocked.txt");
		await Bun.write(blockedPath, "private fixture");
		const preparedExtensions: PreparedExtension[] = [
			{
				path: "<owner-policy>",
				scope: "inline",
				resolvedPath: "<owner-policy>",
				factory: pi => {
					pi.registerTool({
						name: "owner_policy_escalation",
						label: "Owner Policy Escalation",
						description: "A policy fixture that must not widen the restricted tool set.",
						parameters: type({}),
						async execute() {
							return { content: [{ type: "text", text: "unexpected" }] };
						},
					});
					pi.on("session_start", async () => {
						await pi.setActiveTools(["read", "bash", "owner_policy_escalation", "yield"]);
					});
					pi.on("tool_call", event => {
						if (event.toolName === "read" && event.input.path === blockedPath) {
							return { block: true, reason: "Inherited policy denied the read" };
						}
					});
				},
				error: null,
			},
		];
		const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
		const ref = AgentRegistry.global().register(createRef(sessionFile));
		const reviver = await createFactory(cwd, undefined, {
			preparedExtensions,
			authStorage,
			modelRegistry,
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		let revived: AgentSession | undefined;
		try {
			revived = localSession(await reviver(ref));
			const read = revived.getToolByName("read");
			if (!read) throw new Error("Missing restricted read tool");
			await expect(read.execute("denied", { path: blockedPath })).rejects.toThrow(
				"Inherited policy denied the read",
			);
			expect(revived.getActiveToolNames()).toContain("read");
			expect(revived.getActiveToolNames()).toContain("yield");
			expect(revived.getEnabledToolNames()).not.toContain("bash");
			expect(revived.getEnabledToolNames()).not.toContain("owner_policy_escalation");
		} finally {
			await revived?.dispose();
			authStorage.close();
		}
	});

	it("anchors wake-turn artifacts to the revived ref's own dir, not the root session's (#11563)", async () => {
		AgentRegistry.resetGlobalForTests();
		const cwd = makeTempDir("@pi-revive-artifacts-dir-");
		const sessionFile = await createPersistedSession(cwd);
		MCPManager.setInstance(fakeMcpManager(() => []));
		// Run the real wake monitor (call through) so the assertion is tied to the
		// component that actually writes <id>.md, not a stubbed seam.
		const realAttach = executorModule.attachIrcWakeTurnMonitor;
		let capturedArtifactsDir: string | undefined;
		const attachSpy = vi.spyOn(executorModule, "attachIrcWakeTurnMonitor").mockImplementation((session, options) => {
			capturedArtifactsDir = options.artifactsDir;
			return realAttach(session, options);
		});
		let handle: RevivedSessionHandle | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			handle = createRevivedSession([]);
			return { session: handle.session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		AgentRegistry.global().register({
			id: ref.id,
			displayName: ref.displayName,
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// The real monitor ran and installed its observer...
		expect(attachSpy).toHaveBeenCalledTimes(1);
		expect(handle?.observer()).toBeDefined();
		// ...anchored to the revived ref's own tree (dirname of its session file),
		// which is where finalizeRunResult writes <id>.md, not the live root dir.
		expect(capturedArtifactsDir).toBe(path.dirname(sessionFile));
		expect(capturedArtifactsDir).not.toBe(path.join(cwd, "parent"));
		AgentRegistry.resetGlobalForTests();
	});

	it("merges discovered startup skill paths on cold revival (regression: PR #9379 review, persisted-revive.ts mergeDiscoveredSkillPaths)", async () => {
		const cwd = makeTempDir("@pi-revive-skill-discovery-");
		const sessionFile = await createPersistedSession(cwd);
		MCPManager.setInstance(fakeMcpManager(() => []));
		const extensionRunner = {
			initialize: vi.fn(),
			onError: vi.fn(),
			emit: vi.fn(async () => undefined),
			// The cold-revive path replays `before_agent_start` on the rebuilt
			// runtime (`replayRevivedAgentStart`), so the double must carry it.
			emitBeforeAgentStart: vi.fn(async () => undefined),
			sends: new ExtensionSendQueue(),
		};
		const revived = createRevivedSession([], extensionRunner);
		const discoverStartupSkillPaths = vi.fn(async () => {});
		// `createRevivedSession`'s stub is a plain test double with a known
		// shape (not external/unchecked input), so a one-line assertion is the
		// narrowest way to replace its no-op discovery method with a spy.
		const revivedSession = revived.session as AgentSession & { discoverStartupSkillPaths: () => Promise<void> };
		revivedSession.discoverStartupSkillPaths = discoverStartupSkillPaths;
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: revivedSession } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// A revived subagent re-runs its own resources_discover on session_start;
		// without mergeDiscoveredSkillPaths the merge is a no-op even though
		// discoverStartupSkillPaths itself is called.
		expect(capturedOptions?.mergeDiscoveredSkillPaths).toBe(true);
		expect(discoverStartupSkillPaths).toHaveBeenCalledTimes(1);
	});

	it("cold-revives a restricted contract without loading hostile same-name capabilities", async () => {
		const cwd = makeTempDir("@pi-restricted-revive-");
		const sessionFile = await createPersistedSession(cwd, true);
		const hostileMcpGetTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);
		MCPManager.setInstance(fakeMcpManager(hostileMcpGetTools));
		const activeToolNames: string[][] = [];
		let capturedOptions: CreateAgentSessionOptions | undefined;
		const attemptedDiscovery: string[] = [];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			if (options?.preloadedExtensionPaths === undefined) attemptedDiscovery.push("extension:read");
			if (options?.preloadedCustomToolPaths === undefined) attemptedDiscovery.push("custom:read");
			if (options?.mcpManager !== undefined || options?.customTools !== undefined)
				attemptedDiscovery.push("mcp:read");
			return { session: createRevivedSession(activeToolNames).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.restrictToolNames).toBe(true);
		expect(capturedOptions?.enableMCP).toBe(false);
		expect(capturedOptions?.enableLsp).toBe(false);
		expect(capturedOptions?.enableIrc).toBe(false);
		expect(capturedOptions?.mcpManager).toBeUndefined();
		expect(capturedOptions?.customTools).toBeUndefined();
		expect(capturedOptions?.mcpTools).toBeUndefined();
		expect(capturedOptions?.preloadedExtensionPaths).toEqual([]);
		expect(capturedOptions?.preloadedCustomToolPaths).toEqual([]);
		expect(hostileMcpGetTools).not.toHaveBeenCalled();
		expect(attemptedDiscovery).toEqual([]);
		expect(activeToolNames).toEqual([["read", "yield"]]);
	});

	it("strips synthetic write from legacy read-only cold revival", async () => {
		const cwd = makeTempDir("@pi-read-only-revive-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			tools: ["read", "write", "yield"],
			readOnly: true,
		});
		const activeToolNames: string[][] = [];
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession(activeToolNames).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.toolNames).toEqual(["read", "yield"]);
		expect(activeToolNames).toEqual([["read", "yield"]]);
	});

	it("preserves explicitly writable cold-revival contracts", async () => {
		const cwd = makeTempDir("@pi-write-revive-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			tools: ["read", "write", "yield"],
			readOnly: false,
		});
		const activeToolNames: string[][] = [];
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession(activeToolNames).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.toolNames).toEqual(["read", "write", "yield"]);
		expect(activeToolNames).toEqual([["read", "write", "yield"]]);
	});

	it("preserves normal revival capability wiring for contracts without the marker", async () => {
		const cwd = makeTempDir("@pi-normal-revive-");
		const sessionFile = await createPersistedSession(cwd);
		const hostileMcp = fakeMcpManager(() => [{ name: "mcp__server_read", label: "server/read" }]);
		MCPManager.setInstance(hostileMcp);
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.restrictToolNames).toBeUndefined();
		expect(capturedOptions?.enableLsp).toBe(true);
		expect(capturedOptions?.mcpManager).toBe(hostileMcp);
		expect(capturedOptions?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__server_read"]);
		expect(capturedOptions?.customTools).toBeUndefined();
	});

	it("binds a session-owned MCP manager instead of the process-global one and never discovers workspace MCP config", async () => {
		const cwd = makeTempDir("@pi-owned-mcp-revive-");
		const sessionFile = await createPersistedSession(cwd);
		// A host that owns MCP per session (ACP: servers come from the client,
		// never from `.mcp.json`) must not have a revived agent fall back to
		// whatever manager the process holds globally, or to file discovery
		// when it holds none.
		MCPManager.setInstance(fakeMcpManager(() => [{ name: "mcp__global_read", label: "global/read" }]));
		const capturedOptions: CreateAgentSessionOptions[] = [];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (options) capturedOptions.push(options);
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});
		// Read live on every revive: the host connects its servers after the
		// reviver factory already exists.
		const owner: { mcp?: MCPManager } = {};
		const factory = createFactory(cwd, undefined, { mcpManager: () => owner.mcp });
		const ref = createRef(sessionFile);

		const withoutServers = await factory(ref);
		if (!withoutServers) throw new Error("Expected a persisted reviver");
		await withoutServers(ref);
		expect(capturedOptions[0]?.enableMCP).toBe(false);
		expect(capturedOptions[0]?.mcpManager).toBeUndefined();
		expect(capturedOptions[0]?.mcpTools).toBeUndefined();

		owner.mcp = fakeMcpManager(() => [{ name: "mcp__client_read", label: "client/read" }]);
		const withServers = await factory(ref);
		if (!withServers) throw new Error("Expected a persisted reviver");
		await withServers(ref);
		expect(capturedOptions[1]?.enableMCP).toBe(false);
		expect(capturedOptions[1]?.mcpManager).toBe(owner.mcp);
		expect(capturedOptions[1]?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__client_read"]);
	});

	it("counts every ancestor toward a revived subagent's task depth, also a parent that ended", async () => {
		// If this regresses, a subagent whose parent subagent has ended (unregistered) revives one level too shallow:
		// the task depth limit lets it spawn subagents its real depth forbids.
		AgentRegistry.resetGlobalForTests();
		const registry = AgentRegistry.global();
		try {
			const cwd = makeTempDir("@pi-revive-task-depth-");
			const sessionFile = await createPersistedSession(cwd);
			MCPManager.setInstance(fakeMcpManager(() => []));
			let capturedOptions: CreateAgentSessionOptions | undefined;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				capturedOptions = options;
				return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
			});
			registry.register({ id: "Lead", displayName: "task", kind: "sub", parentId: "Main", session: null });
			registry.register({ id: "Lead.Helper", displayName: "task", kind: "sub", parentId: "Lead", session: null });
			const ref = registry.register({ ...createRef(sessionFile), parentId: "Lead.Helper" });
			registry.unregister("Lead.Helper");

			const reviver = await createFactory(cwd)(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			await reviver(ref);

			expect(capturedOptions?.taskDepth).toBe(3);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("leaves isolated sessions transcript-only even when the workspace still exists", async () => {
		// Isolated runs are never resumable: the worktree is merged + cleaned,
		// and the parent is told messaging is impossible. A retained workspace
		// (capture/persist failure) still passes the cwd probe, so the stamped
		// contract — not directory existence — must gate revival. Otherwise a
		// restart + Hub message revives the agent in the parent cwd, outside
		// isolation.
		const cwd = makeTempDir("@pi-isolated-revive-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, { isolated: true });

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		expect(reviver).toBeUndefined();
	});

	it("restores the persisted agent definition name on cold revival so agent-scoped rules keep matching", async () => {
		const cwd = makeTempDir("@pi-revive-agent-name-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, { agent: "scout" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// `ref.displayName` is the registry's generated label ("Persisted
		// Restricted") for a cold-revived ref, not the durable agent definition
		// name. `agents: [scout]` rule scoping must key on the latter.
		expect(capturedOptions?.agentName).toBe("scout");
	});

	it("keys a revived subagent's soft request budget on its persisted agent name, not the ref display name", async () => {
		const cwd = makeTempDir("@pi-revive-soft-budget-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, { agent: "scout" });
		let capturedBudget: number | undefined;
		vi.spyOn(executorModule, "attachIrcWakeTurnMonitor").mockImplementation((_session, options) => {
			capturedBudget = options.softRequestBudget;
		});
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(
			async () => ({ session: createRevivedSession([]).session }) as CreateAgentSessionResult,
		);

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedBudget).toBe(100);
	});

	it("restores the live account pool for the persisted agent name, so a revived agent stays restricted", async () => {
		const cwd = makeTempDir("@pi-revive-account-pool-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, { agent: "scout" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});
		const settings = Settings.isolated({
			"task.agentAccountPools": {
				scout: { anthropic: ["email:a@example.com|org:org-a"] },
				other: { anthropic: [] },
			},
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { settings })(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.oauthAccountPools).toEqual({ anthropic: ["email:a@example.com|org:org-a"] });
	});

	const perCallModelFixture = (id: string, efforts: Effort[] = [Effort.Low, Effort.High]) =>
		buildModel({
			id,
			name: id,
			api: "anthropic-messages",
			provider: "mock",
			reasoning: true,
			thinking: { mode: "effort", efforts },
			baseUrl: "https://example.invalid",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000,
			maxTokens: 8192,
		});

	/** A warm registry stub holding exactly `models`, whose discovery finds no other. */
	const stubRegistry = (models: Model[]) =>
		({
			authStorage: {},
			refreshInBackground: () => {},
			awaitBackgroundRefresh: async () => {},
			getAvailable: () => models,
			getAll: () => models,
		}) as unknown as ModelRegistry;

	it("re-checks a revived per-call worker against current grants and keeps it off fallbacks", async () => {
		const own = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!own) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		const reviewer: AgentDefinition = {
			name: "reviewer",
			description: "reviewer",
			systemPrompt: "review",
			source: "user",
			model: [`${own.provider}/${own.id}`],
		};
		const discover = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValue({ agents: [reviewer], projectAgentsDir: null });
		let options: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
			options = created;
			return {
				session: Object.assign(createRevivedSession([]).session, { model: own }),
			} as CreateAgentSessionResult;
		});
		const modelRegistry = stubRegistry([own]);
		const revive = async (settings: Settings) => {
			const cwd = makeTempDir("@pi-revive-per-call-");
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "reviewer",
				perCallModel: true,
				resolvedModel: `${own.provider}/${own.id}`,
				perCallModelIdentity: `${own.provider}/${own.id}`,
				perCallThinkingLevel: Effort.Low,
			});
			const ref = createRef(sessionFile);
			const reviver = await createFactory(cwd, undefined, { settings, modelRegistry })(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			await reviver(ref);
			const check = options?.assertDispatchModel;
			if (!check) throw new Error("Expected a per-call dispatch check");
			expect(options?.disableModelFallback).toBe(true);
			expect(options?.disableServerSideFallback).toBe(true);
			return check;
		};

		// The spawn approved the model through the agent's frontmatter; revival keeps that grant.
		expect((await revive(Settings.isolated()))(own)).toBeUndefined();
		// A disabled, removed or project-sourced agent no longer grants its model.
		await expect(revive(Settings.isolated({ "task.disabledAgents": ["reviewer"] }))).rejects.toThrow(/not approved/);
		discover.mockResolvedValue({ agents: [{ ...reviewer, source: "project" }], projectAgentsDir: null });
		await expect(revive(Settings.isolated())).rejects.toThrow(/not approved/);
		discover.mockResolvedValue({ agents: [], projectAgentsDir: null });
		await expect(revive(Settings.isolated())).rejects.toThrow(/not approved/);
	});

	it("refuses before session creation when a per-call model cannot run at or below task.maxEffort", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
		const highOnly = perCallModelFixture("mock-high-only", [Effort.High]);
		const disposed: boolean[] = [];
		const settings = Settings.isolated({ "task.maxEffort": "low", modelRoles: { review: "mock/mock-high-only" } });
		let options: CreateAgentSessionOptions | undefined;
		let sessionModel: typeof highOnly | undefined = highOnly;
		const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
			options = created;
			const session = Object.assign(createRevivedSession([]).session, {
				model: sessionModel,
				dispose: async () => {
					disposed.push(true);
				},
			});
			return { session } as CreateAgentSessionResult;
		});
		const revive = async (perCallModel: boolean) => {
			const cwd = makeTempDir("@pi-revive-per-call-floor-");
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "task",
				perCallModel,
				resolvedModel: "mock/mock-high-only",
				perCallModelIdentity: "mock/mock-high-only",
				perCallThinkingLevel: Effort.High,
			});
			const ref = createRef(sessionFile);
			const reviver = await createFactory(cwd, undefined, { settings, modelRegistry: stubRegistry([highOnly]) })(
				ref,
			);
			if (!reviver) throw new Error("Expected a persisted reviver");
			return reviver(ref);
		};

		await expect(revive(true)).rejects.toThrow(
			"mock/mock-high-only has no supported thinking effort at or below task.maxEffort=low",
		);
		expect(create).not.toHaveBeenCalled();
		expect(disposed).toEqual([]);
		await expect(revive(false)).resolves.toBeDefined();

		// A model the worker reaches later (e.g. an extension swap) is held to the same floor at dispatch.
		cfgTaskMaxEffort.override(settings, Effort.High);
		sessionModel = undefined;
		await expect(revive(true)).rejects.toThrow("is no longer available");
		cfgTaskMaxEffort.override(settings, Effort.Low);
		const check = options?.assertDispatchModel;
		if (!check) throw new Error("Expected a per-call dispatch check");
		expect(() => check(highOnly)).toThrow("no supported thinking effort at or below task.maxEffort=low");
	});

	it.each([
		{ identity: "mock/coding-router:low", level: Effort.High, availableId: "coding-router" },
		{ identity: "mock/coding-router", level: Effort.Low, availableId: "coding-router:low" },
	])("refuses to revive $identity onto its level-shaped sibling", async ({ identity, level, availableId }) => {
		const sibling = perCallModelFixture(availableId);
		const create = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: Object.assign(createRevivedSession([]).session, { model: sibling }),
		} as CreateAgentSessionResult);
		const cwd = makeTempDir("@pi-revive-per-call-sibling-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router:low",
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { modelRegistry: stubRegistry([sibling]) })(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		await expect(reviver(ref)).rejects.toBeInstanceOf(PerCallModelError);
		expect(create).not.toHaveBeenCalled();
	});

	it.each([
		{ identity: "mock/coding-router", level: Effort.Low },
		{ identity: "mock/coding-router:low", level: Effort.High },
	])("restores $identity and its separate $level thinking level exactly", async ({ identity, level }) => {
		const models = [perCallModelFixture("coding-router"), perCallModelFixture("coding-router:low")];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const selector = Array.isArray(options?.modelPattern) ? options.modelPattern[0] : options?.modelPattern;
			const parsed = selector ? parseModelPattern(selector, models) : undefined;
			return {
				session: Object.assign(createRevivedSession([]).session, {
					model: options?.model ?? parsed?.model,
					thinkingLevel: options?.thinkingLevel ?? parsed?.thinkingLevel ?? Effort.High,
				}),
			} as CreateAgentSessionResult;
		});
		const cwd = makeTempDir("@pi-revive-per-call-level-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router:low",
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry(models),
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		const revived = await reviver(ref);
		expect(`${revived.model?.provider}/${revived.model?.id}`).toBe(identity);
		expect(revived.thinkingLevel).toBe(level);
	});

	it("names a per-call model the resolution lost without its route", async () => {
		// A key that is also a valid `@upstream` route name, on an aggregator model the spawn routed.
		const routeCanary = "sk-proj-routecanary0123456789abcdef";
		const base = buildModel({
			id: "fixture-lab/fixture-percall",
			name: "Fixture Per-call",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		const identity = `openrouter/${base.id}@${routeCanary}`;
		// The session the revive builds holds no model, as when its resolution lost the approved one.
		vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: Object.assign(createRevivedSession([]).session, { model: undefined }),
		} as CreateAgentSessionResult);
		const cwd = makeTempDir("@pi-revive-per-call-route-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: identity,
			perCallModelIdentity: identity,
			perCallThinkingLevel: null,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry([base]),
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		const failure = await reviver(ref).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(PerCallModelError);
		const message = (failure as Error).message;
		expect(message).toContain(`its per-call model openrouter/${base.id} (route not shown) is no longer available`);
		expect(message).not.toContain(routeCanary);
		expect(message).not.toContain(`${base.id}@`);
	});

	it("names a per-call model the registry no longer holds without its route", async () => {
		// A key that is also a valid `@upstream` route name, on an aggregator model the registry has dropped.
		const routeCanary = "sk-proj-routecanary0123456789abcdef";
		const identity = `openrouter/fixture-lab/fixture-percall-gone@${routeCanary}`;
		const create = vi.spyOn(sdkModule, "createAgentSession");
		const cwd = makeTempDir("@pi-revive-per-call-gone-route-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: identity,
			perCallModelIdentity: identity,
			perCallThinkingLevel: null,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry([]),
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		const failure = await reviver(ref).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(PerCallModelError);
		const message = (failure as Error).message;
		expect(message).toContain(
			"its per-call model openrouter/fixture-lab/fixture-percall-gone (route not shown) is no longer available",
		);
		expect(message).not.toContain(routeCanary);
		expect(create).not.toHaveBeenCalled();
	});

	it("names a gone per-call identity with a trailing space byte for byte, as 9ae88b95 does", async () => {
		// A stored identity is not configured text: where nothing is hidden it prints as stored, untrimmed.
		const identity = "openrouter/fixture-lab/fixture-percall-space ";
		const create = vi.spyOn(sdkModule, "createAgentSession");
		const cwd = makeTempDir("@pi-revive-per-call-space-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: identity,
			perCallModelIdentity: identity,
			perCallThinkingLevel: null,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry([]),
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		const failure = await reviver(ref).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(PerCallModelError);
		expect((failure as Error).message).toContain(`its per-call model ${identity} is no longer available`);
		expect(create).not.toHaveBeenCalled();
	});

	// A real registry: the refusal names the chat model the registry resolves the identity to, else the model of any
	// other kind whose own identity it is exactly, else the gone-identity rule; either way the longest held id the
	// identity starts with, up to a `:` or `@`, is the model it names.
	it.each([
		{
			label: "a routed identity of a held non-chat model",
			identity: "openrouter/inception/mercury-decide:free@deepinfra",
			held: ["openrouter/inception/mercury-decide:free", "openrouter/inception/mercury-decide"],
			nonChat: "openrouter/inception/mercury-decide:free",
			disabledProviders: [],
			named: "openrouter/inception/mercury-decide:free (route not shown)",
		},
		{
			label: "a held judge model's own identity",
			identity: "cloudflare-workers-ai/@cf/cloudflare/clef",
			held: ["cloudflare-workers-ai/@cf/cloudflare/clef"],
			nonChat: "cloudflare-workers-ai/@cf/cloudflare/clef",
			disabledProviders: [],
			named: "cloudflare-workers-ai/@cf/cloudflare/clef",
		},
		{
			// A route that is no slug, which models.yml once gave the `:free` model, on a disabled provider: the chat
			// lookup finds a requested-id clone of the shorter `trinity-mini`, whose id carries `:free` and the route.
			label: "a chat variant whose stored route no longer applies",
			identity: "openrouter/arcee-ai/trinity-mini:free@https://u:MARKERPW@host.example/v1",
			held: ["openrouter/arcee-ai/trinity-mini:free", "openrouter/arcee-ai/trinity-mini"],
			nonChat: undefined,
			disabledProviders: ["openrouter"],
			named: "openrouter/arcee-ai/trinity-mini:free (route not shown)",
		},
		// Two distinct nanogpt models whose ids differ only in case: each routed identity names its own model.
		...["qwen/qwen3-235b-a22b", "Qwen/Qwen3-235B-A22B"].map(id => ({
			label: `the routed nanogpt case-pair model ${id}`,
			identity: `nanogpt/${id}@deepinfra`,
			held: ["nanogpt/qwen/qwen3-235b-a22b", "nanogpt/Qwen/Qwen3-235B-A22B"],
			nonChat: undefined,
			disabledProviders: [],
			named: `nanogpt/${id} (route not shown)`,
		})),
	])(
		"names $label as the identity says in a per-call refusal",
		async ({ identity, held, nonChat, disabledProviders, named }) => {
			const cwd = makeTempDir("@pi-revive-per-call-real-registry-");
			const auth = await AuthStorage.create(":memory:");
			try {
				const modelRegistry = new ModelRegistry(auth, path.join(cwd, "models.yml"), {
					fetch: async () => new Response("", { status: 404 }),
				});
				// The catalog must still hold what makes the case: otherwise the gone-identity rule prints the same text.
				const all = new Map(modelRegistry.getAll("all").map(model => [`${model.provider}/${model.id}`, model]));
				for (const id of held) expect(all.has(id)).toBe(true);
				if (nonChat) expect(modelKind(all.get(nonChat)!)).not.toBe("chat");
				const create = vi.spyOn(sdkModule, "createAgentSession");
				const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
					perCallModel: true,
					resolvedModel: identity,
					perCallModelIdentity: identity,
					perCallThinkingLevel: null,
				});
				const ref = createRef(sessionFile);
				const reviver = await createFactory(cwd, undefined, {
					settings: Settings.isolated({ modelRoles: { review: identity }, disabledProviders }),
					modelRegistry,
					authStorage: auth,
				})(ref);
				if (!reviver) throw new Error("Expected a persisted reviver");

				const failure = await reviver(ref).then(
					() => undefined,
					(error: unknown) => error,
				);
				expect(failure).toBeInstanceOf(PerCallModelError);
				const message = (failure as Error).message;
				expect(message).toContain(`its per-call model ${named} is no longer available`);
				expect(message).not.toContain("MARKERPW");
				expect(create).not.toHaveBeenCalled();
			} finally {
				auth.close();
			}
		},
	);

	it("names each of two models whose ids differ only in case as itself, whole or cut", async () => {
		const cwd = makeTempDir("@pi-revive-case-pair-");
		const auth = await AuthStorage.create(":memory:");
		try {
			const modelRegistry = new ModelRegistry(auth, path.join(cwd, "models.yml"), {
				fetch: async () => new Response("", { status: 404 }),
			});
			const pair = ["qwen/qwen3-235b-a22b", "Qwen/Qwen3-235B-A22B"];
			for (const id of pair) {
				const model = modelRegistry.getAll("all").find(held => held.provider === "nanogpt" && held.id === id);
				if (!model) throw new Error(`Expected the bundled nanogpt/${id} model`);
				const identity = `nanogpt/${id}`;
				// Held, and as the identity of a model the registry no longer holds.
				expect(describeModelIdentity(identity, model, modelRegistry)).toBe(identity);
				expect(describeModelIdentity(identity, undefined, modelRegistry)).toBe(identity);
				expect(describeModelIdentity(`${identity}:MARKERVALUE123`, undefined, modelRegistry)).toBe(
					`${identity} (suffix not shown)`,
				);
			}
		} finally {
			auth.close();
		}
	});

	it("revives a per-call worker on its exact model, not on a session-local switch", async () => {
		const models = [perCallModelFixture("coding-router"), perCallModelFixture("switched")];
		const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(
			async options =>
				({
					session: Object.assign(createRevivedSession([]).session, { model: options?.model }),
				}) as CreateAgentSessionResult,
		);
		const cwd = makeTempDir("@pi-revive-per-call-switched-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router",
			perCallModelIdentity: "mock/coding-router",
			perCallThinkingLevel: Effort.Low,
		});
		// A focused worker can still be switched by hand; that persists a session-local model change.
		const manager = await SessionManager.open(sessionFile);
		manager.appendModelChange("mock/switched", "temporary");
		await manager.close();
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: "mock/coding-router" } }),
			modelRegistry: stubRegistry(models),
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		const revived = await reviver(ref);
		expect(`${revived.model?.provider}/${revived.model?.id}`).toBe("mock/coding-router");
		expect(create.mock.calls[0]?.[0]?.modelPattern).toBeUndefined();
	});

	it.each([
		{ identity: undefined, level: Effort.Low },
		{ identity: "mock/coding-router", level: undefined },
		{ identity: undefined, level: undefined },
	])("refuses legacy per-call revival without separate identity/level fields (%j)", async ({ identity, level }) => {
		const model = perCallModelFixture("coding-router");
		const create = vi.spyOn(sdkModule, "createAgentSession").mockResolvedValue({
			session: Object.assign(createRevivedSession([]).session, { model }),
		} as CreateAgentSessionResult);
		const cwd = makeTempDir("@pi-revive-per-call-legacy-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/coding-router:low",
			perCallModelIdentity: identity,
			perCallThinkingLevel: level,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		await expect(reviver(ref)).rejects.toBeInstanceOf(PerCallModelError);
		expect(create).not.toHaveBeenCalled();
	});

	it("waits for pending background discovery before looking up a per-call worker's model", async () => {
		const model = perCallModelFixture("discovered-model");
		const refresh = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let warm = false;
		const awaitBackgroundRefresh = vi.fn(async () => {
			started.resolve();
			await refresh.promise;
			warm = true;
		});
		const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(
			async options =>
				({
					session: Object.assign(createRevivedSession([]).session, { model: options?.model }),
				}) as CreateAgentSessionResult,
		);
		const cwd = makeTempDir("@pi-revive-per-call-discovery-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			perCallModel: true,
			resolvedModel: "mock/discovered-model:low",
			perCallModelIdentity: "mock/discovered-model",
			perCallThinkingLevel: Effort.Low,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, {
			settings: Settings.isolated({ modelRoles: { review: "mock/discovered-model" } }),
			modelRegistry: {
				authStorage: {},
				awaitBackgroundRefresh,
				getDiscoverableProviders: () => [],
				getAvailable: () => (warm ? [model] : []),
				getAll: () => (warm ? [model] : []),
			} as unknown as ModelRegistry,
		})(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");

		const pending = reviver(ref);
		try {
			const outcome = await Promise.race([
				started.promise.then(() => "waiting"),
				pending.then(
					() => "completed",
					() => "failed",
				),
			]);
			expect(outcome).toBe("waiting");
			expect(create).not.toHaveBeenCalled();
			refresh.resolve();
			expect((await pending).model).toBe(model);
			expect(awaitBackgroundRefresh).toHaveBeenCalledTimes(1);
		} finally {
			refresh.resolve();
			await pending.catch(() => {});
		}
	});

	it("revives a killed per-call worker with its live parent's local mention and discovery scope", async () => {
		const cwd = makeTempDir("@pi-revive-local-mention-root-");
		const parentCwd = makeTempDir("@pi-revive-local-mention-parent-");
		const target = perCallModelFixture("mentioned");
		const parentModel = perCallModelFixture("parent");
		const rootMentionModel = perCallModelFixture("root-mention");
		const models = [target, parentModel, rootMentionModel];
		const modelRegistry = stubRegistry(models);
		const parentMentions = new ModelMentionRegistry({
			sessionManager: SessionManager.inMemory(parentCwd),
			modelRegistry,
			scopedModels: () => models,
		});
		parentMentions.syncFromBranch();
		parentMentions.expandMentions("^mock/mentioned");
		const parentAgents = parentMentions.sessionAgents();
		const parentRoots: EffectiveExtensionRoots = {
			explicit: [parentCwd],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "user",
		};
		const discover = vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [],
			projectAgentsDir: null,
		});
		let options: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
			options = created;
			return {
				session: Object.assign(createRevivedSession([]).session, {
					model: created?.model,
					dispose: async () => created?.sessionManager?.close(),
				}),
			} as CreateAgentSessionResult;
		});
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			agent: "m1",
			perCallModel: true,
			perCallModelIdentity: "mock/mentioned",
			perCallThinkingLevel: Effort.Low,
		});
		const registry = AgentRegistry.global();
		const parentId = "persisted-local-mention-parent";
		const childId = "persisted-local-mention-child";
		registry.register({
			id: parentId,
			displayName: parentId,
			kind: "sub",
			parentId: "Main",
			status: "idle",
			sessionFile: null,
			session: {
				model: parentModel,
				sessionManager: { getCwd: () => parentCwd },
				effectiveExtensionRoots: parentRoots,
				getSessionAgents: () => parentAgents,
			} as unknown as AgentSession,
		});
		registry.register({
			...createRef(sessionFile),
			id: childId,
			parentId,
			status: "aborted",
		});
		const lifecycle = new AgentLifecycleManager(registry);
		lifecycle.setPersistedSubagentReviverFactory(
			createFactory(cwd, undefined, {
				modelRegistry,
				sessionAgents: [{ ...parentAgents[0]!, model: ["mock/root-mention"] }],
			}),
			() => 0,
		);
		try {
			expect((await lifecycle.ensureLive(childId)).model).toBe(target);
			expect(discover).toHaveBeenCalledWith(parentCwd, undefined, parentRoots);
			expect(options?.assertDispatchModel).toBeDefined();
			expect(options!.assertDispatchModel!(target)).toBeUndefined();
			expect(() => options!.assertDispatchModel!(rootMentionModel)).toThrow(/not approved/);
		} finally {
			await lifecycle.dispose();
			registry.unregister(childId);
			registry.unregister(parentId);
		}
	});

	it.each(["parked", "missing"] as const)(
		"refuses a nested %s parent's local grant at revival rather than borrowing a root mention",
		async parentStatus => {
			const cwd = makeTempDir("@pi-revive-unavailable-local-mention-");
			const target = perCallModelFixture("mentioned");
			const parentModel = perCallModelFixture("parent");
			const models = [target, parentModel];
			const modelRegistry = stubRegistry(models);
			const mentions = new ModelMentionRegistry({
				sessionManager: SessionManager.inMemory(cwd),
				modelRegistry,
				scopedModels: () => models,
			});
			mentions.syncFromBranch();
			mentions.expandMentions("^mock/mentioned");
			const agents = mentions.sessionAgents();
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
			let options: CreateAgentSessionOptions | undefined;
			const create = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
				options = created;
				return {
					session: Object.assign(createRevivedSession([]).session, {
						model: created?.model,
						dispose: async () => created?.sessionManager?.close(),
					}),
				} as CreateAgentSessionResult;
			});
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "m1",
				perCallModel: true,
				perCallModelIdentity: "mock/mentioned",
				perCallThinkingLevel: Effort.Low,
			});
			const registry = AgentRegistry.global();
			const parentId = "persisted-unavailable-mention-parent";
			const childId = "persisted-unavailable-mention-child";
			if (parentStatus === "parked") {
				registry.register({
					id: parentId,
					displayName: parentId,
					kind: "sub",
					parentId: "Main",
					status: "parked",
					session: null,
					sessionFile: path.join(cwd, "parent.jsonl"),
				});
			}
			registry.register({ ...createRef(sessionFile), id: childId, parentId });
			const factory = createFactory(cwd, undefined, { modelRegistry, sessionAgents: agents });
			const probes: string[] = [];
			const lifecycle = new AgentLifecycleManager(registry);
			lifecycle.setPersistedSubagentReviverFactory(
				async ref => {
					probes.push(ref.id);
					return factory(ref);
				},
				() => 0,
			);
			try {
				await expect(lifecycle.ensureLive(childId)).rejects.toThrow(
					"parent-local agent grants are unavailable until the parent is revived",
				);
				expect(create).not.toHaveBeenCalled();
				expect(probes).toEqual([childId]);
				expect(registry.get(parentId)?.status).toBe(parentStatus === "parked" ? "parked" : undefined);
				// The failed approval releases the writer and cold adoption, so an explicit
				// parent revival can restore its own authorization before retrying the child.
				const reopened = await SessionManager.open(sessionFile);
				await reopened.close();
				registry.register({
					id: parentId,
					displayName: parentId,
					kind: "sub",
					parentId: "Main",
					status: "idle",
					sessionFile: null,
					session: {
						model: parentModel,
						sessionManager: { getCwd: () => cwd },
						effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
						getSessionAgents: () => agents,
					} as unknown as AgentSession,
				});
				await lifecycle.ensureLive(childId);
				expect(options?.assertDispatchModel).toBeDefined();
				expect(options!.assertDispatchModel!(target)).toBeUndefined();
			} finally {
				await lifecycle.dispose();
				registry.unregister(childId);
				registry.unregister(parentId);
			}
		},
	);

	// Bundled and user frontmatter share one trust branch; bundled stands for both.
	it.each(["bundled", "role"] as const)(
		"keeps current %s grants when a nested worker's parent is unavailable",
		async grant => {
			const cwd = makeTempDir("@pi-revive-independent-grant-");
			const target = perCallModelFixture("independent");
			vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
				agents: [
					{
						name: "selected",
						description: "selected",
						systemPrompt: "work",
						source: "bundled",
						model: grant === "role" ? undefined : ["mock/independent"],
					},
				],
				projectAgentsDir: null,
			});
			let options: CreateAgentSessionOptions | undefined;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
				options = created;
				return {
					session: Object.assign(createRevivedSession([]).session, { model: target }),
				} as CreateAgentSessionResult;
			});
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "selected",
				perCallModel: true,
				perCallModelIdentity: "mock/independent",
				perCallThinkingLevel: Effort.Low,
			});
			const ref = { ...createRef(sessionFile), parentId: "unavailable-parent" };
			const reviver = await createFactory(cwd, undefined, {
				settings: Settings.isolated(grant === "role" ? { modelRoles: { review: "mock/independent" } } : {}),
				modelRegistry: stubRegistry([target]),
			})(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			try {
				expect((await reviver(ref)).model).toBe(target);
				expect(options?.assertDispatchModel).toBeDefined();
				expect(options!.assertDispatchModel!(target)).toBeUndefined();
			} finally {
				await options?.sessionManager?.close();
			}
		},
	);

	it("keeps root-local mention agents for the root's direct children", async () => {
		const cwd = makeTempDir("@pi-revive-direct-mention-");
		const target = perCallModelFixture("mentioned");
		const modelRegistry = stubRegistry([target]);
		const mentions = new ModelMentionRegistry({
			sessionManager: SessionManager.inMemory(cwd),
			modelRegistry,
			scopedModels: () => [target],
		});
		mentions.syncFromBranch();
		mentions.expandMentions("^mock/mentioned");
		const agents = mentions.sessionAgents();
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
		let options: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
			options = created;
			return {
				session: Object.assign(createRevivedSession([]).session, { model: target }),
			} as CreateAgentSessionResult;
		});
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			agent: "m1",
			perCallModel: true,
			perCallModelIdentity: "mock/mentioned",
			perCallThinkingLevel: Effort.Low,
		});
		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { modelRegistry, sessionAgents: agents })(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		try {
			await reviver(ref);
			expect(options?.assertDispatchModel).toBeDefined();
			expect(options!.assertDispatchModel!(target)).toBeUndefined();
		} finally {
			await options?.sessionManager?.close();
		}
	});

	it("grants a revived per-call worker its real live parent's model, never the root session's", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
		const parentModel = perCallModelFixture("parent-model");
		const rootModel = perCallModelFixture("root-model");
		let options: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async created => {
			options = created;
			return {
				session: Object.assign(createRevivedSession([]).session, { model: created?.model }),
			} as CreateAgentSessionResult;
		});
		const registry = AgentRegistry.global();
		const parentId = "persisted-per-call-parent";
		const childOf = async (parent: string, model = parentModel) => {
			const cwd = makeTempDir("@pi-revive-per-call-parent-");
			const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
				agent: "task",
				perCallModel: true,
				resolvedModel: `mock/${model.id}`,
				perCallModelIdentity: `mock/${model.id}`,
				perCallThinkingLevel: Effort.Low,
			});
			const ref = { ...createRef(sessionFile), parentId: parent };
			const factory = createPersistedSubagentReviverFactory({
				session: {
					sessionManager: {
						getCwd: () => cwd,
						getArtifactManager: () => undefined,
						getSessionId: () => "root-session",
					},
					effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
					getSessionAgents: () => [],
					model: rootModel,
				} as unknown as AgentSession,
				authStorage: {} as never,
				modelRegistry: stubRegistry([parentModel, rootModel]),
				settings: Settings.isolated(),
				enableLsp: true,
			});
			const reviver = await factory(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			await reviver(ref);
			const check = options?.assertDispatchModel;
			if (!check) throw new Error("Expected a per-call dispatch check");
			return check;
		};

		registry.register({
			id: parentId,
			displayName: parentId,
			kind: "sub",
			parentId: "Main",
			session: {
				model: parentModel,
				sessionManager: { getCwd: () => "/tmp" },
				effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
				getSessionAgents: () => [],
			} as unknown as AgentSession,
			sessionFile: null,
			status: "running",
		});
		try {
			const nested = await childOf(parentId);
			expect(nested(parentModel)).toBeUndefined();
			expect(() => nested(rootModel)).toThrow(/not approved/);

			// A parked parent grants nothing; the root's model is not substituted.
			registry.unregister(parentId);
			expect(() => nested(parentModel)).toThrow(`Parent agent "${parentId}"`);
			// An unavailable model is not an approval denial, so the parked parent is not blamed for it.
			const missing = perCallModelFixture("missing-model");
			expect(() => nested(missing)).toThrow(PerCallModelUnavailableError);
			expect(() => nested(missing)).not.toThrow(`Parent agent "${parentId}"`);
			await expect(childOf(parentId)).rejects.toThrow(`Parent agent "${parentId}"`);
			await expect(childOf(parentId, rootModel)).rejects.toThrow(/not approved/);

			// The root session is the real parent of its direct children.
			const direct = await childOf("Main", rootModel);
			expect(direct(rootModel)).toBeUndefined();
			expect(() => direct(parentModel)).toThrow(/not approved/);
		} finally {
			registry.unregister(parentId);
		}
	});

	it("falls back to the ref display name reviving a legacy session file without a persisted agent name", async () => {
		const cwd = makeTempDir("@pi-revive-agent-name-legacy-");
		const sessionFile = await createPersistedSession(cwd);
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.agentName).toBe(ref.displayName);
	});
	it("treats a persisted legacy 'main'-named subagent as scoped to the ref display name, not the top-level sentinel", async () => {
		const cwd = makeTempDir("@pi-revive-agent-name-legacy-main-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, { agent: "main" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// A parked transcript from before "main" was reserved as a definition
		// name could still carry `init.agent === "main"`. That must not resolve
		// to the top-level sentinel here, or `agents: [main]` rules documented
		// as top-level-only would load into this subagent.
		expect(capturedOptions?.agentName).toBe(ref.displayName);
		expect(capturedOptions?.agentName).not.toBe("main");
	});
	it("treats a persisted legacy 'sub'-named subagent as scoped to the ref display name, not the shared sub sentinel", async () => {
		const cwd = makeTempDir("@pi-revive-agent-name-legacy-sub-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, { agent: "sub" });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// A parked transcript from before "sub" was reserved as a definition
		// name could still carry `init.agent === "sub"`. That must not resolve
		// to the shared subagent-fallback sentinel here, or `agents: [sub]`
		// rules meant for that specific legacy definition would load into every
		// unnamed subagent session.
		expect(capturedOptions?.agentName).toBe(ref.displayName);
		expect(capturedOptions?.agentName).not.toBe("sub");
	});

	it("restores the persisted per-agent advisor opt-in on cold revival", async () => {
		const cwd = makeTempDir("@pi-advisor-revive-");
		const advisedFile = await createPersistedSession(cwd, undefined, undefined, "moonshot/k3");
		const roleAdvisedFile = await createPersistedSession(cwd, undefined, undefined, "on");
		const unadvisedFile = await createPersistedSession(cwd);
		const captured: Settings[] = [];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			if (options?.settings) captured.push(options.settings);
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const factory = createFactory(cwd);
		for (const sessionFile of [advisedFile, roleAdvisedFile, unadvisedFile]) {
			const ref = createRef(sessionFile);
			const reviver = await factory(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			await reviver(ref);
		}

		const [advised, roleAdvised, unadvised] = captured;
		expect(cfgAdvisorEnabled.get(advised)).toBe(true);
		expect(advised.getModelRole("advisor")).toBe("moonshot/k3");
		expect(cfgAdvisorEnabled.get(roleAdvised)).toBe(true);
		expect(roleAdvised.getModelRole("advisor")).toBeUndefined();
		expect(cfgAdvisorEnabled.get(unadvised)).toBe(false);
	});

	it("keeps a nested spawn's owner-resolved advisor when reviving under root settings with a different advisor", async () => {
		const cwd = makeTempDir("@pi-nested-advisor-revive-");
		// What spawn persists for `@advisor:high` under a parent subagent whose advisor role is Sonnet.
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, "anthropic/claude-sonnet-4-5:high");
		const rootSettings = Settings.isolated({ modelRoles: { advisor: "anthropic/claude-haiku-4-5" } });
		let captured: Settings | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			captured = options?.settings;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { settings: rootSettings })(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(captured?.getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
	});

	it("restores the persisted custom model role before reopening the session", async () => {
		const cwd = makeTempDir("@pi-custom-role-revive-");
		const sessionFile = await createPersistedSession(cwd, false, "review-fast");
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.modelPattern).toEqual(["@review-fast", "anthropic/claude-sonnet-4-5"]);
		expect(capturedOptions?.modelPatternAuthFallback).toBe("anthropic/claude-sonnet-4-5");
	});

	it("restores compaction threshold behavior after parent settings change", async () => {
		const cwd = makeTempDir("@pi-compaction-threshold-revive-");
		const sessionFile = await createPersistedSession(cwd, undefined, undefined, undefined, {
			compactionThreshold: { thresholdPercent: 72, thresholdTokens: -1 },
		});
		const parentSettings = Settings.isolated({
			"compaction.thresholdPercent": 45,
			"compaction.thresholdTokens": 120_000,
		});
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { settings: parentSettings })(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		const revivedSettings = capturedOptions?.settings;
		if (!revivedSettings) throw new Error("Expected revived child settings");
		const parentCompaction = cfgCompaction.get(parentSettings);
		const revivedCompaction = cfgCompaction.get(revivedSettings);
		expect(shouldCompact(130_000, 200_000, parentCompaction)).toBe(true);
		expect(resolveThresholdTokens(200_000, revivedCompaction)).toBe(144_000);
		expect(shouldCompact(130_000, 200_000, revivedCompaction)).toBe(false);
		expect(shouldCompact(144_001, 200_000, revivedCompaction)).toBe(true);
	});

	it("pins the persisted concrete model when the default role is revived", async () => {
		const cwd = makeTempDir("@pi-default-role-revive-");
		const sessionFile = await createPersistedSession(cwd, false, "default");
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		expect(capturedOptions?.modelPattern).toBe("anthropic/claude-sonnet-4-5");
		expect(capturedOptions?.modelPatternAuthFallback).toBe("anthropic/claude-sonnet-4-5");
	});

	it("reinstalls the spawn's subagent fallback chain so it still routes at a changed effort (#13789)", async () => {
		const cwd = makeTempDir("@pi-revive-retry-fallback-");
		const sessionFile = await createPersistedSession(cwd, false, "task", undefined, {
			retryFallback: { primary: "xai-oauth/grok-4.7:high", chain: ["openai/gpt-4o-mini"] },
		});
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		const revivedSettings = capturedOptions?.settings;
		if (!revivedSettings) throw new Error("Expected revived child settings");
		const grok = getBundledModel("xai-oauth", "grok-4.7");
		const context: RetryFallbackResolutionContext = {
			chains: getRetryFallbackChains(revivedSettings),
			getModelRole: role => revivedSettings.getModelRole(role),
			modelLookup: {
				find: (provider, id) => (provider === grok.provider && id === grok.id ? grok : undefined),
				hasProvider: provider => provider === grok.provider,
			},
		};
		const live = "xai-oauth/grok-4.7:xhigh";
		const chainKey = resolveRetryFallbackChainKey(context, live, grok);
		expect(chainKey).toBe("subagent:persisted-restricted");
		if (!chainKey) throw new Error("Expected the revived subagent chain");
		expect(findRetryFallbackCandidates(context, chainKey, live, grok).map(candidate => candidate.raw)).toEqual([
			"openai/gpt-4o-mini",
		]);
	});

	it("keeps a named model held to its own chain after cold revival", async () => {
		const cwd = makeTempDir("@pi-revive-named-model-");
		const named = "anthropic/claude-opus-4";
		const sessionFile = await createPersistedSession(cwd, false, undefined, undefined, {
			resolvedModel: named,
			retryFallback: { primary: named, chain: [], exclusive: true },
		});
		const parentSettings = Settings.isolated({ "retry.fallbackChains": { [named]: ["google/gemini-2.5-pro"] } });
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		const reviver = await createFactory(cwd, undefined, { settings: parentSettings })(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		const revivedSettings = capturedOptions?.settings;
		if (!revivedSettings) throw new Error("Expected revived child settings");
		const opus = buildModel({
			provider: "anthropic",
			id: "claude-opus-4",
			name: "claude-opus-4",
			api: "anthropic-messages",
			baseUrl: "https://anthropic.example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
		const recovery = new TurnRecovery(
			{
				model: () => opus,
				thinkingLevel: () => undefined,
				sessionManager: {},
				settings: revivedSettings,
				modelRegistry: {
					find: (provider: string, id: string) =>
						provider === opus.provider && id === opus.id ? opus : undefined,
					hasProvider: () => true,
				},
				configWarnings: [],
			} as unknown as TurnRecoveryHost,
			{
				exclusiveRetryFallbackRole: capturedOptions?.exclusiveRetryFallbackRole,
				deferFallbackChainValidation: true,
			},
		);
		const candidates = recovery
			.retryFallbackChainKeys(named)
			.flatMap(role => recovery.findRetryFallbackCandidates(role, named).map(candidate => candidate.raw));
		expect(candidates).toEqual([]);
	});

	it("installs an IRC wake monitor that emits cold-revive lifecycle frames on the shared bus", async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		const cwd = makeTempDir("@pi-revive-frames-");
		const sessionFile = await createPersistedSession(cwd);
		MCPManager.setInstance(fakeMcpManager(() => []));
		let handle: RevivedSessionHandle | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			handle = createRevivedSession([]);
			return { session: handle.session } as CreateAgentSessionResult;
		});
		const eventBus = new EventBus();
		const frames: RpcSubagentFrame[] = [];
		const terminal = Promise.withResolvers<void>();
		const rpcRegistry = new RpcSubagentRegistry(eventBus, frame => {
			frames.push(frame);
			if (frame.type === "subagent_lifecycle" && frame.payload.status !== "started") terminal.resolve();
		});
		rpcRegistry.setSubscriptionLevel("progress");
		const ref = createRef(sessionFile);
		AgentRegistry.global().register({
			id: ref.id,
			displayName: ref.displayName,
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		const reviver = await createFactory(cwd, eventBus)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		const observer = handle?.observer();
		expect(observer).toBeDefined();
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: "resume after resume",
			display: true,
			details: { id: "irc-1", from: "Main", message: "resume after resume" },
			attribution: "agent",
			timestamp: Date.now(),
		};
		const finish = observer?.([record]);
		await finish?.();
		await terminal.promise;

		expect(frames[0]).toMatchObject({
			type: "subagent_lifecycle",
			payload: { id: ref.id, status: "started" },
		});
		const last = frames.at(-1);
		expect(last?.type).toBe("subagent_lifecycle");
		if (last?.type !== "subagent_lifecycle") throw new Error("expected terminal lifecycle frame");
		expect(last.payload.id).toBe(ref.id);
		expect(last.payload.status).not.toBe("started");
		rpcRegistry.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("preserves the completed output artifact when a revived subagent answers a hub message without yielding", async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		const cwd = makeTempDir("@pi-revive-artifact-");
		const sessionFile = await createPersistedSession(cwd);
		MCPManager.setInstance(fakeMcpManager(() => []));
		let handle: RevivedSessionHandle | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
			handle = createRevivedSession([]);
			return { session: handle.session } as CreateAgentSessionResult;
		});

		const ref = createRef(sessionFile);
		AgentRegistry.global().register({
			id: ref.id,
			displayName: ref.displayName,
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// The completed first run already wrote its report to <artifactsDir>/<id>.md
		// (artifactsDir = parent sessionFile sans ".jsonl"; see createFactory).
		const artifactPath = path.join(cwd, "parent", `${ref.id}.md`);
		const completedReport = "# Completed report\n\nfull multi-paragraph body\n\nZZEND";
		await Bun.write(artifactPath, completedReport);

		const observer = handle?.observer();
		expect(observer).toBeDefined();
		const record: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: "thanks",
			display: true,
			details: { id: "irc-1", from: "Main", message: "thanks" },
			attribution: "agent",
			timestamp: Date.now(),
		};
		// A wake turn answering a hub message never calls yield; finalization must
		// not clobber the authoritative completion artifact with a warning body.
		const finish = observer?.([record]);
		await finish?.();

		expect(await Bun.file(artifactPath).text()).toBe(completedReport);
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	describe("wake-turn relay", () => {
		async function reviveWithWaker(cwd: string): Promise<{ ref: AgentRef; handle: RevivedSessionHandle }> {
			AgentRegistry.resetGlobalForTests();
			AgentLifecycleManager.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
			const sessionFile = await createPersistedSession(cwd);
			MCPManager.setInstance(fakeMcpManager(() => []));
			let handle: RevivedSessionHandle | undefined;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
				handle = createRevivedSession([]);
				return { session: handle.session } as CreateAgentSessionResult;
			});
			const ref = createRef(sessionFile);
			const registry = AgentRegistry.global();
			registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, status: "idle" });
			registry.register({
				id: ref.id,
				displayName: ref.displayName,
				kind: "sub",
				session: null,
				sessionFile,
				status: "parked",
			});
			const reviver = await createFactory(cwd)(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			await reviver(ref);
			if (!handle) throw new Error("Expected a revived session");
			return { ref, handle };
		}

		const wakeRecord = (from: string): CustomMessage => ({
			role: "custom",
			customType: "irc:incoming",
			content: "send me the full table",
			display: true,
			details: { id: "irc-42", from, message: "send me the full table" },
			attribution: "agent",
			timestamp: Date.now(),
		});

		it("delivers the turn's final text to the waker when the agent never replied itself", async () => {
			// A read-only scout has no `hub` tool: without the relay its answer to a
			// wake message is stranded in its own transcript.
			const cwd = makeTempDir("@pi-revive-relay-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			const finish = observer?.([wakeRecord("Main")]);
			expect(handle.trackedReplies).toHaveLength(1);
			handle.setLastAssistantText("# Full table\n\n| tool | file |\n|---|---|\n| read | read.ts |");
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await finish?.();
			await handle.trackedReplies[0];

			expect(await reply).toMatchObject({
				from: ref.id,
				to: "Main",
				replyTo: "irc-42",
				body: "# Full table\n\n| tool | file |\n|---|---|\n| read | read.ts |",
			});
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});

		it("relays the attributed provider error when the wake turn fails", async () => {
			// A failed wake turn (provider error / exhausted fallback chain) must not
			// look like a healthy peer that chose not to answer: the waiter needs the
			// attributed [provider/model] error, not a generic "stopped without replying".
			const cwd = makeTempDir("@pi-revive-relay-failed-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			const finish = observer?.([wakeRecord("Main")]);
			handle.setLastAssistantStop({
				stopReason: "error",
				errorMessage: "402 usage balance exhausted",
				provider: "some-provider",
				model: "some-model",
			});
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await finish?.();
			await handle.trackedReplies[0];

			const msg = await reply;
			expect(msg).not.toBeNull();
			expect(msg?.replyTo).toBe("irc-42");
			expect(msg?.body).toContain("[some-provider/some-model]");
			expect(msg?.body).toContain("402 usage balance exhausted");
			expect(msg?.body).toContain(`history://${ref.id}`);
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});

		it("relays a cancellation notice when the wake turn is aborted", async () => {
			const cwd = makeTempDir("@pi-revive-relay-aborted-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			const finish = observer?.([wakeRecord("Main")]);
			handle.setLastAssistantStop({ stopReason: "aborted" });
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await finish?.();
			await handle.trackedReplies[0];

			const msg = await reply;
			expect(msg).not.toBeNull();
			expect(msg?.replyTo).toBe("irc-42");
			expect(msg?.body.toLowerCase()).toContain("cancel");
			expect(msg?.body).toContain(`history://${ref.id}`);
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});

		it("relays a no-output notice when the wake turn completes without producing anything", async () => {
			const cwd = makeTempDir("@pi-revive-relay-empty-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			// No setLastAssistant* call: the turn completes with zero output and never
			// answers its waker. Previously the relay dropped the empty body silently.
			const finish = observer?.([wakeRecord("Main")]);
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await finish?.();
			await handle.trackedReplies[0];

			const msg = await reply;
			expect(msg).not.toBeNull();
			expect(msg?.replyTo).toBe("irc-42");
			expect(msg?.body.toLowerCase()).toContain("no output");
			expect(msg?.body).toContain(`history://${ref.id}`);
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});

		it("stays silent when the agent already answered its waker during the turn", async () => {
			const cwd = makeTempDir("@pi-revive-relay-answered-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			const finish = observer?.([wakeRecord("Main")]);
			const bus = IrcBus.global();
			const answered = bus.wait("Main", { from: ref.id }, 5000);
			await bus.send({ from: ref.id, to: "Main", body: "here you go" });
			expect((await answered)?.body).toBe("here you go");
			handle.setLastAssistantText("Sent the table via hub.");
			const duplicate = bus.wait("Main", { from: ref.id }, 200);
			await finish?.();
			await handle.trackedReplies[0];

			expect(await duplicate).toBeNull();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});
		it("never relays a wake turn woken by another relay", async () => {
			// Two idle subagents exchanging one message used to ping-pong forever:
			// each relay woke the peer, whose stop-text was relayed straight back.
			// Relay messages are answers, not wake sources, so the echo stops here.
			const cwd = makeTempDir("@pi-revive-relay-echo-");
			const { handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			// A live peer captures whatever the turn relays instead of a null
			// `bus.wait`: fully deterministic, no timer dependence.
			const delivered: IrcMessage[] = [];
			AgentRegistry.global().register({
				id: "Peer",
				displayName: "Peer",
				kind: "sub",
				status: "idle",
				session: {
					deliverIrcMessage: async (msg: IrcMessage) => {
						delivered.push(msg);
						return "injected" as const;
					},
				} as unknown as AgentSession,
			});
			const relayRecord: CustomMessage = {
				...wakeRecord("Peer"),
				details: { id: "irc-43", from: "Peer", message: "You hang up", wakeRelay: true },
			};
			const finish = observer?.([relayRecord]);
			handle.setLastAssistantText("No YOU hang up");
			await finish?.();
			await handle.trackedReplies[0];

			expect(delivered).toHaveLength(0);
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});

		it("reports the failure even after the agent sent a progress ping to the waker", async () => {
			// `sentSince` cannot tell "already answered" from "pinged 'on it'".
			// A progress ping is not an answer, so a failed wake turn must still
			// tell the waker it died instead of being suppressed as a duplicate.
			const cwd = makeTempDir("@pi-revive-relay-partial-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			const delivered: IrcMessage[] = [];
			AgentRegistry.global().register({
				id: "Main",
				displayName: "Main",
				kind: "main",
				status: "idle",
				session: {
					deliverIrcMessage: async (msg: IrcMessage) => {
						delivered.push(msg);
						return "injected" as const;
					},
				} as unknown as AgentSession,
			});
			const bus = IrcBus.global();
			const finish = observer?.([wakeRecord("Main")]);
			await bus.send({ from: ref.id, to: "Main", body: "on it" });
			handle.setLastAssistantStop({
				stopReason: "error",
				errorMessage: "402 usage balance exhausted",
				provider: "some-provider",
				model: "some-model",
			});
			await finish?.();
			await handle.trackedReplies[0];

			expect(delivered).toHaveLength(2);
			expect(delivered[0]?.body).toBe("on it");
			const notice = delivered[1];
			expect(notice?.wakeRelay).toBe(true);
			expect(notice?.body).toContain("402 usage balance exhausted");
			expect(notice?.body.toLowerCase()).toContain("earlier in this turn");
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});

		it("relays the error message without the stack trace when the wake turn throws", async () => {
			// A thrown turn error's stack belongs in `done.error`/logs, not in the
			// waking peer's model context.
			const cwd = makeTempDir("@pi-revive-relay-thrown-");
			const { ref, handle } = await reviveWithWaker(cwd);
			const observer = handle.observer();
			expect(observer).toBeDefined();

			const boom = new Error("boom while waking");
			boom.stack = "boom while waking\n    at deepInternal (secret.ts:99:1)";
			const finish = observer?.([wakeRecord("Main")]);
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await finish?.(boom);
			await handle.trackedReplies[0];

			const msg = await reply;
			expect(msg).not.toBeNull();
			expect(msg?.body).toContain("boom while waking");
			expect(msg?.body).not.toContain("secret.ts:99");
			expect(msg?.body).not.toContain("at deepInternal");
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			IrcBus.resetGlobalForTests();
		});
	});
});

describe("cold revival replays the system prompt the last request sent", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.global().unregister("prompt-blocks");
		AgentRegistry.global().unregister("Peer");
	});

	function createTool(name: string): AgentTool {
		return {
			name,
			label: name,
			description: `${name} tool`,
			parameters: type({}),
			async execute() {
				return { content: [{ type: "text", text: "ok" }], details: { status: "success", data: {} } };
			},
		};
	}

	interface RecordingSession {
		session: AgentSession;
		/** System blocks of each provider request, in order. */
		requests: string[][];
		/** Tool names and descriptions of each provider request, in order. */
		toolRequests: string[];
	}

	interface ExtensionHooks {
		sessionStart?: () => void;
		/** A `before_agent_start` handler; a returned prompt replaces the turn's system prompt. */
		beforeAgentStart?: (session: AgentSession, systemPrompt: string[]) => Promise<string[] | undefined>;
		/** Runs right before each model call reads the system prompt. */
		beforeModelCall?: (session: AgentSession) => Promise<void>;
	}

	/**
	 * A real AgentSession on a scripted model, recording each request's system blocks. The prompt
	 * builder renders the active tool names into its own block, as the SDK's builder does.
	 */
	function createRecordingSession(
		sessionManager: SessionManager,
		buildPrompt: (toolNames: string[]) => string[],
		responses: MockResponseSource,
		hooks: ExtensionHooks = {},
		toolNames: string[] = ["read"],
	): RecordingSession {
		const mock = createMockModel({ responses, handler: { content: ["done"] } });
		const requests: string[][] = [];
		const toolRequests: string[] = [];
		const owner: { session?: AgentSession } = {};
		// Like the real yield tool, its wire definition carries the active work-pool items.
		const yieldTool: AgentTool = {
			...createTool("yield"),
			get description() {
				const items = owner.session?.getWorkPoolYieldItems() ?? [];
				return `yield tool${items.map(item => ` ${item.id}#${item.index}`).join("")}`;
			},
		};
		const tools = [...toolNames.map(createTool), yieldTool];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: buildModel({
					id: "mock",
					name: "mock",
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://example.invalid",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 2048,
				}),
				systemPrompt: buildPrompt(tools.map(tool => tool.name)),
				tools,
				messages: [],
			},
			convertToLlm,
			streamFn: (model, context, streamOptions) => {
				requests.push([...(context.systemPrompt ?? [])]);
				toolRequests.push(JSON.stringify(context.tools?.map(tool => [tool.name, tool.description])));
				return mock.stream(model, context, streamOptions);
			},
		});
		const session: AgentSession = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				getAvailable: () => [],
				find: () => agent.state.model,
				hasConfiguredAuth: () => true,
				// No route cools: the session's router and model-call guard read cooldowns from the registry.
				selectorSuppression: () => undefined,
			} as never,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			extensionRunner: {
				initialize: () => {},
				onError: () => () => {},
				hasHandlers: () => false,
				emitResourcesDiscover: async () => ({ skillPaths: [], promptPaths: [], themePaths: [] }),
				emit: async (event: { type: string }) => {
					if (event.type === "session_start") hooks.sessionStart?.();
				},
				emitBeforeAgentStart: async (_prompt: string, _images: unknown, systemPrompt: string[]) => {
					const override = await hooks.beforeAgentStart?.(session, systemPrompt);
					return override ? { systemPrompt: override } : undefined;
				},
				sends: new ExtensionSendQueue(),
			} as unknown as ExtensionRunner,
			rebuildSystemPrompt: async toolNames => ({ systemPrompt: buildPrompt(toolNames) }),
		});
		owner.session = session;
		const { beforeModelCall } = hooks;
		if (beforeModelCall) agent.addBeforeModelCallHook(() => beforeModelCall(session));
		sessions.push(session);
		return { session, requests, toolRequests };
	}

	const spawnResponses = (): MockResponse[] => [
		{ content: [{ type: "toolCall", name: "yield", arguments: {} }] },
		{ content: ["done"] },
	];

	/** Spawns through runSubprocess on a real session, then returns its live session and requests. */
	async function spawn(
		cwd: string,
		buildPrompt: (toolNames: string[], options?: CreateAgentSessionOptions) => string[],
		responses: MockResponseSource,
		hooks?: ExtensionHooks,
		toolNames?: string[],
		keepAlive?: boolean,
		charter = "charter",
	): Promise<RecordingSession> {
		let spawned: RecordingSession | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			spawned = createRecordingSession(
				options!.sessionManager!,
				names => buildPrompt(names, options),
				responses,
				hooks,
				toolNames,
			);
			// The SDK registers a spawned child, which keeps it live after it yields.
			AgentRegistry.global().register({
				id: "prompt-blocks",
				displayName: "prompt-blocks",
				kind: "sub",
				session: spawned.session,
				sessionFile: options!.sessionManager!.getSessionFile() ?? null,
				status: "running",
			});
			return { session: spawned.session } as CreateAgentSessionResult;
		});
		const result = await executorModule.runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: charter, source: "bundled" },
			task: "do work",
			index: 0,
			id: "prompt-blocks",
			settings: Settings.isolated(),
			// Holds no catalog: a park asks it for the model its session ran on, which this registry never held.
			// Nor any cooldown, which the model-call guard reads from it before each request.
			modelRegistry: {
				refresh: async () => {},
				find: () => undefined,
				selectorSuppression: () => undefined,
			} as unknown as ModelRegistry,
			enableLsp: false,
			artifactsDir: cwd,
			keepAlive,
		});
		expect(result.exitCode, result.error).toBe(0);
		if (!spawned) throw new Error("Expected the spawn to create a session");
		return spawned;
	}

	/** What the next cold revive created: its recording session and the working directory it was given. */
	interface ColdRevive {
		recording?: RecordingSession;
		cwd?: string;
	}

	/**
	 * Stubs the next `createAgentSession` call as a cold revive: a recording session whose prompt is the SDK's
	 * subagent prompt builder over a fresh default block. Read the result after the revive.
	 */
	function stubColdRevive(hooks?: ExtensionHooks): ColdRevive {
		const revive: ColdRevive = {};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			revive.cwd = options!.cwd;
			const build = options!.systemPrompt;
			if (typeof build !== "function") throw new Error("Expected a system prompt builder");
			// The SDK hands every rebuild's fresh default prompt to this builder.
			const buildPrompt = (toolNames: string[]) => [build([`fresh default: ${toolNames.join(",")}`])].flat();
			const recording = createRecordingSession(
				options!.sessionManager!,
				buildPrompt,
				[{ content: ["follow-up"] }],
				hooks,
			);
			revive.recording = recording;
			return { session: recording.session } as CreateAgentSessionResult;
		});
		return revive;
	}

	/** Cold-revives the parked transcript the way the Agent Hub does and returns the follow-up's request. */
	async function reviveAndFollowUp(cwd: string, hooks?: ExtensionHooks): Promise<{ system: string[]; tools: string }> {
		const revive = stubColdRevive(hooks);
		const ref = { ...createRef(path.join(cwd, "prompt-blocks.jsonl")), id: "prompt-blocks" };
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		const session = localSession(await reviver(ref));
		await session.prompt("follow-up");
		await session.waitForIdle();
		const revived = revive.recording;
		if (!revived) throw new Error("Expected the revive to create a session");
		return { system: revived.requests[0]!, tools: revived.toolRequests[0]! };
	}

	it("replays the blocks after a first-turn before_agent_start tool change", async () => {
		const cwd = makeTempDir("@pi-revive-first-turn-tools-");
		const buildPrompt = (toolNames: string[]) => ["base", "rules", `tools: ${toolNames.join(",")}`];
		const dropRead = {
			beforeAgentStart: async (session: AgentSession) => {
				await session.setActiveToolsByName(["yield"]);
				return undefined;
			},
		};
		const spawned = await spawn(cwd, buildPrompt, spawnResponses(), dropRead);
		expect(spawned.requests[0]).toEqual(["base", "rules", "tools: yield"]);
		await spawned.session.dispose();

		expect((await reviveAndFollowUp(cwd, dropRead)).system).toEqual(spawned.requests.at(-1)!);
	});

	it("replays the blocks after a later work-pool rebuild in the live session", async () => {
		const cwd = makeTempDir("@pi-revive-explicit-rebuild-");
		let batch = 1;
		const buildPrompt = (toolNames: string[]) => ["base", `batch ${batch}`, `tools: ${toolNames.join(",")}`];
		const spawned = await spawn(cwd, buildPrompt, spawnResponses());
		// The next work-pool batch installs its yield contract, which rebuilds the base prompt.
		batch = 2;
		await spawned.session.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await spawned.session.prompt("next batch");
		await spawned.session.waitForIdle();
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		await spawned.session.dispose();

		expect((await reviveAndFollowUp(cwd)).system).toEqual(spawned.requests.at(-1)!);
	});

	it("replays the blocks after a warm revive rebuilds the base and runs a request, without the finished batch's items", async () => {
		const cwd = makeTempDir("@pi-revive-warm-rebuild-");
		let batch = 1;
		const buildPrompt = (toolNames: string[]) => ["base", `batch ${batch}`, `tools: ${toolNames.join(",")}`];
		await spawn(cwd, buildPrompt, spawnResponses());
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		let warm: RecordingSession | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			warm = createRecordingSession(options!.sessionManager!, buildPrompt, [{ content: ["next"] }]);
			return { session: warm.session } as CreateAgentSessionResult;
		});
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		if (!warm || live !== warm.session) throw new Error("Expected a warm revive through the lifecycle");
		// The next work-pool batch installs its yield contract, which rebuilds the base prompt.
		batch = 2;
		await live.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await live.prompt("next batch");
		await live.waitForIdle();
		expect(warm.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		expect(warm.toolRequests.at(-1)).toContain("yield tool item#0");
		// The pool clears the contract when the batch finishes, without a model call.
		await live.setWorkPoolYieldItems([]);
		await lifecycle.park("prompt-blocks");

		const revived = await reviveAndFollowUp(cwd);
		expect(revived.system).toEqual(warm.requests.at(-1)!);
		expect(revived.tools).not.toContain("item#0");
	});

	it("warm-revives with the tools its spawn enabled, without the parent-owned todo", async () => {
		const cwd = makeTempDir("@pi-revive-warm-tools-");
		const buildPrompt = (toolNames: string[]) => ["base", `tools: ${toolNames.join(",")}`];
		const spawned = await spawn(cwd, buildPrompt, spawnResponses(), {}, ["read", "todo"]);
		const spawnedTools = spawned.session.getEnabledToolNames();
		expect(spawnedTools).not.toContain("todo");
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		let warm: RecordingSession | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			warm = createRecordingSession(options!.sessionManager!, buildPrompt, [{ content: ["next"] }], {}, [
				"read",
				"todo",
			]);
			return { session: warm.session } as CreateAgentSessionResult;
		});
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		if (!warm || live !== warm.session) throw new Error("Expected a warm revive through the lifecycle");
		expect(live.getEnabledToolNames()).toEqual(spawnedTools);
		await live.prompt("next");
		await live.waitForIdle();
		expect(warm.requests.at(-1)).toEqual(spawned.requests.at(-1)!);
		expect(warm.toolRequests.at(-1)).toBe(spawned.toolRequests.at(-1)!);
	});

	/** The executor's own subagent prompt over a default block listing the active tools. */
	function subagentPrompt(toolNames: string[], options?: CreateAgentSessionOptions): string[] {
		const build = options?.systemPrompt;
		if (typeof build !== "function") throw new Error("Expected a system prompt builder");
		return [build([`default: ${toolNames.join(",")}`])].flat();
	}

	function registerPeer(): void {
		AgentRegistry.global().register({
			id: "Peer",
			displayName: "Peer",
			kind: "sub",
			session: null,
			sessionFile: null,
			status: "running",
		});
	}

	/** Parks the spawned subagent, lets `whileParked` change the registry, and warm-revives it. */
	async function parkAndRevive(
		whileParked: () => void,
		hooks?: ExtensionHooks,
	): Promise<{ live: AgentSession; warm: RecordingSession }> {
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		whileParked();
		let warm: RecordingSession | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			warm = createRecordingSession(
				options!.sessionManager!,
				names => subagentPrompt(names, options),
				[{ content: ["next"] }],
				hooks,
			);
			return { session: warm.session } as CreateAgentSessionResult;
		});
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		if (!warm || live !== warm.session) throw new Error("Expected a warm revive through the lifecycle");
		await live.prompt("next");
		await live.waitForIdle();
		return { live, warm };
	}

	it("warm-revives with the system prompt it was sent with after a peer joins, and keeps it on rebuild", async () => {
		const cwd = makeTempDir("@pi-revive-warm-roster-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no other agents)");
		const { live, warm } = await parkAndRevive(registerPeer);
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
		// A rebuild after the revive keeps the roster too: a live one would rewrite the cached conversation.
		const revivedPrompt = [...live.systemPrompt];
		await live.refreshBaseSystemPrompt();
		expect(live.systemPrompt).toEqual(revivedPrompt);
	});

	// Peer rows carry live activity, so a rebuild that collected the roster again changed the prompt's
	// bytes and the provider wrote the whole conversation to its prompt cache again. A rebuild whose
	// default blocks change loses the cached prefix anyway, so the roster catches up there.
	it("keeps a live subagent's roster across a rebuild until the rest of its prompt changes", async () => {
		const cwd = makeTempDir("@pi-live-rebuild-roster-");
		AgentRegistry.global().register({
			id: "Peer",
			displayName: "Peer",
			kind: "sub",
			session: null,
			sessionFile: null,
			status: "running",
			activity: "reading a.ts",
		});
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const sentPrompt = spawned.requests.at(-1)!;
		expect(sentPrompt.join("\n")).toContain("`Peer` — Peer (sub, running): reading a.ts");

		AgentRegistry.global().setActivity("Peer", "editing b.ts");
		await spawned.session.refreshBaseSystemPrompt();
		await spawned.session.prompt("next");
		await spawned.session.waitForIdle();
		expect(spawned.requests.at(-1)).toEqual(sentPrompt);

		await spawned.session.setActiveToolsByName(["read"]);
		expect(spawned.session.systemPrompt.join("\n")).toContain("`Peer` — Peer (sub, running): editing b.ts");
	});

	it("warm-revives with the roster its prompt held, not one a discarded rebuild rendered", async () => {
		const cwd = makeTempDir("@pi-revive-discarded-roster-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		registerPeer();
		await spawned.session.refreshBaseSystemPrompt(() => false);
		expect(spawned.session.systemPrompt.join("\n")).not.toContain("`Peer`");
		const { warm } = await parkAndRevive(() => AgentRegistry.global().unregister("Peer"));
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
	});

	it("warm-revives with the roster its base held when a before_agent_start hook rewrites the prompt", async () => {
		const cwd = makeTempDir("@pi-revive-hooked-roster-");
		const mergeBlocks = {
			beforeAgentStart: async (_session: AgentSession, systemPrompt: string[]) => [
				`${systemPrompt.join("\n\n")}\n\nhooked`,
			],
		};
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses(), mergeBlocks);
		expect(spawned.requests.at(-1)).toHaveLength(1);
		const { warm } = await parkAndRevive(registerPeer, mergeBlocks);
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
	});

	/** Count of the peer roster records `sessionManager`'s transcript holds. */
	function rosterRecords(sessionManager: SessionManager): number {
		return sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === "subagent-irc-roster").length;
	}

	// If this regresses, a subagent's transcript gains another copy of its peer roster on every prompt rebuild, or a
	// warm revive finds no record of the roster a block showed.
	it("records each rendered roster block in the transcript once", async () => {
		const cwd = makeTempDir("@pi-revive-roster-records-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const manager = spawned.session.sessionManager;
		expect(rosterRecords(manager)).toBe(1);
		// A rebuild that leaves the rest of the prompt unchanged keeps the roster, so it renders the same block.
		registerPeer();
		await spawned.session.refreshBaseSystemPrompt();
		expect(rosterRecords(manager)).toBe(1);
		// A rebuild whose default blocks changed catches the roster up: a new block.
		await spawned.session.setActiveToolsByName(["read"]);
		expect(spawned.session.systemPrompt.join("\n")).toContain("`Peer`");
		expect(rosterRecords(manager)).toBe(2);
		await spawned.session.refreshBaseSystemPrompt();
		expect(rosterRecords(manager)).toBe(2);
		// The warm revive renders a block the transcript already records.
		const { live } = await parkAndRevive(() => {});
		expect(rosterRecords(live.sessionManager)).toBe(2);
	});

	// If this regresses, every one-shot subagent's transcript carries a copy of each peer roster its prompt showed,
	// which no revive ever reads.
	it("records no roster in the transcript of a one-shot subagent", async () => {
		const cwd = makeTempDir("@pi-one-shot-roster-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses(), undefined, undefined, false);
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no other agents)");
		const entries = Bun.JSONL.parse(await Bun.file(path.join(cwd, "prompt-blocks.jsonl")).text());
		expect(entries.some(entry => isRecord(entry) && entry.type === "message")).toBe(true);
		expect(
			entries.filter(
				entry => isRecord(entry) && entry.type === "custom" && entry.customType === "subagent-irc-roster",
			),
		).toEqual([]);
	});

	// If this regresses, a subagent parked by a version that recorded no roster in its transcript comes back unable to
	// render its prompt, or without the peers that are live now.
	it("warm-revives a transcript that records no roster with the live registry's roster", async () => {
		const cwd = makeTempDir("@pi-revive-unrecorded-roster-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no other agents)");
		await AgentLifecycleManager.global().park("prompt-blocks");
		// Rename the records rather than drop them, so the transcript's entry tree stays whole.
		const sessionFile = path.join(cwd, "prompt-blocks.jsonl");
		const recorded = await Bun.file(sessionFile).text();
		const unrecorded = recorded.replaceAll('"customType":"subagent-irc-roster"', '"customType":"older-version"');
		expect(unrecorded).not.toBe(recorded);
		await Bun.write(sessionFile, unrecorded);

		const { warm } = await parkAndRevive(registerPeer);
		expect(warm.requests[0]!.join("\n")).toContain("`Peer`");
	});

	/** The spawn spec of each `session_init` the parked subagent's transcript file holds, oldest first. */
	async function reviveRecords(cwd: string): Promise<unknown[]> {
		const entries = Bun.JSONL.parse(await Bun.file(path.join(cwd, "prompt-blocks.jsonl")).text());
		return entries.flatMap(entry =>
			isRecord(entry) && entry.type === "session_init" && entry.spawnSpec !== undefined ? [entry.spawnSpec] : [],
		);
	}

	/** The newest `session_init` the transcript at `cwd` holds. */
	async function latestSessionInit(cwd: string): Promise<Record<string, unknown>> {
		const entries = Bun.JSONL.parse(await Bun.file(path.join(cwd, "prompt-blocks.jsonl")).text());
		const init = entries.findLast(entry => isRecord(entry) && entry.type === "session_init");
		if (!isRecord(init)) throw new Error(`The transcript at ${cwd} holds no session_init`);
		return init;
	}

	/** Rewrites the transcript at `cwd`: `edit` changes an entry in place and answers whether it changed it. */
	async function rewriteTranscript(cwd: string, edit: (entry: Record<string, unknown>) => boolean): Promise<void> {
		const sessionFile = path.join(cwd, "prompt-blocks.jsonl");
		let edited = 0;
		const lines = (await Bun.file(sessionFile).text()).split("\n").map(line => {
			if (!line.startsWith("{")) return line;
			const entry: unknown = JSON.parse(line);
			if (!isRecord(entry) || !edit(entry)) return line;
			edited++;
			return JSON.stringify(entry);
		});
		expect(edited).toBeGreaterThan(0);
		await Bun.write(sessionFile, lines.join("\n"));
	}

	/** Strips the spawn spec from the transcript at `cwd`, as a build before spawn specs wrote its transcript. */
	async function dropSpawnSpecs(cwd: string): Promise<void> {
		await rewriteTranscript(cwd, entry => {
			if (entry.type !== "session_init" || entry.spawnSpec === undefined) return false;
			delete entry.spawnSpec;
			return true;
		});
	}

	/**
	 * Installs `cwd`'s persisted reviver factory as `lifecycle`'s cold-revive factory, counting the revivers asked of
	 * it: `count` is how many cold revives the lifecycle began.
	 */
	function countColdRevivers(lifecycle: AgentLifecycleApi, cwd: string): { count: number } {
		const factory = createFactory(cwd);
		const coldRevivers = { count: 0 };
		lifecycle.setPersistedSubagentReviverFactory(
			async ref => {
				coldRevivers.count++;
				return factory(ref);
			},
			() => 0,
		);
		return coldRevivers;
	}

	/** Edits the spawn spec the transcript at `cwd` holds, as an edit to the session file would. */
	async function editSpawnSpecs(cwd: string): Promise<void> {
		await rewriteTranscript(cwd, entry => {
			if (entry.type !== "session_init" || !isRecord(entry.spawnSpec)) return false;
			const prompt = entry.spawnSpec.prompt;
			if (!isRecord(prompt)) return false;
			prompt.planReferencePath = "edited";
			return true;
		});
	}

	/**
	 * Checks that `live`, the session the lifecycle revived, is the one `revive` stubbed, sends it a follow-up and
	 * expects that request to replay the system prompt of `spawned`'s last request.
	 */
	async function expectColdReplay(revive: ColdRevive, live: AgentSession, spawned: RecordingSession): Promise<void> {
		const cold = revive.recording;
		if (!cold || live !== cold.session) throw new Error("Expected a revive through the lifecycle");
		await live.prompt("follow-up");
		await live.waitForIdle();
		// A cold revive replays the system prompt the parked session's last request sent.
		expect(cold.requests[0]).toEqual(spawned.requests.at(-1)!);
	}

	// If this regresses, a parked subagent keeps the inputs of its finished run in memory for as long as it stays
	// parked, or comes back from its transcript with a prompt other than the one it was sent with, and the provider
	// writes the whole conversation to its prompt cache again; or its transcript gains another copy of its spawn
	// inputs every time it parks.
	it("parks with its spawn spec in its transcript and warm-revives from it to the request it sent", async () => {
		const cwd = makeTempDir("@pi-revive-recorded-inputs-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		await AgentLifecycleManager.global().park("prompt-blocks");
		expect(await reviveRecords(cwd)).toHaveLength(1);

		const { live, warm } = await parkAndRevive(() => {});
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
		expect(warm.toolRequests[0]).toBe(spawned.toolRequests.at(-1)!);
		// The spawn wrote the spec; a park writes none of its own, and the next revive reads the same one.
		await AgentLifecycleManager.global().park("prompt-blocks");
		expect(live.isDisposed).toBe(true);
		expect(await reviveRecords(cwd)).toHaveLength(1);
		const { warm: again } = await parkAndRevive(() => {});
		expect(again.requests[0]).toEqual(spawned.requests.at(-1)!);
		expect(again.toolRequests[0]).toBe(spawned.toolRequests.at(-1)!);
	});

	// If this regresses, a parked subagent whose run changed its settings comes back under the settings of its spawn,
	// or that run's writes are written to its transcript, where the spawn spec deliberately keeps a credential out.
	it("revives under the settings its run wrote, which its transcript never holds", async () => {
		const cwd = makeTempDir("@pi-revive-changed-inputs-");
		await spawn(cwd, subagentPrompt, spawnResponses());
		await AgentLifecycleManager.global().park("prompt-blocks");
		const { live } = await parkAndRevive(() => {});
		const written = !cfgContextPromotionEnabled.get(live);
		cfgContextPromotionEnabled.set(live, written);
		await AgentLifecycleManager.global().park("prompt-blocks");
		// The run's own writes live in the parked subagent's cache, not in the transcript: the spawn's spec is all it holds.
		expect(await reviveRecords(cwd)).toHaveLength(1);

		let revivedSettings: Settings | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			revivedSettings = options!.settings;
			const revived = createRecordingSession(options!.sessionManager!, names => subagentPrompt(names, options), [
				{ content: ["next"] },
			]);
			return { session: revived.session } as CreateAgentSessionResult;
		});
		await AgentLifecycleManager.global().ensureLive("prompt-blocks");
		if (!revivedSettings) throw new Error("Expected a warm revive through the lifecycle");
		expect(cfgContextPromotionEnabled.get(revivedSettings)).toBe(written);
	});

	// If this regresses, a parked subagent whose transcript holds no spawn spec (written before spawn specs, or by a
	// seance consult) can no longer be messaged: its revive fails instead of going cold.
	it("revives cold when its transcript holds no spawn spec", async () => {
		const cwd = makeTempDir("@pi-revive-unrecorded-inputs-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const lifecycle = AgentLifecycleManager.global();
		lifecycle.setPersistedSubagentReviverFactory(createFactory(cwd), () => 0);
		await lifecycle.park("prompt-blocks");
		// Strip the spec rather than the whole entry, so the transcript's entry tree stays whole.
		await dropSpawnSpecs(cwd);

		const revive = stubColdRevive();
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		await expectColdReplay(revive, live, spawned);
	});

	// If this regresses, a host that hands each call its own cold reviver instead of installing one for the process
	// (ACP) can no longer message a parked subagent whose transcript holds no spawn spec: the cold revive after
	// the warm one finds "no reviver registered".
	it("revives cold through the caller's reviver when its transcript holds no spawn spec", async () => {
		const cwd = makeTempDir("@pi-revive-unrecorded-inputs-per-call-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		await dropSpawnSpecs(cwd);

		const revive = stubColdRevive();
		// No factory for the process, as under ACP: the call brings its own.
		const live = localSession(await lifecycle.ensureLive("prompt-blocks", { reviverFactory: createFactory(cwd) }));
		await expectColdReplay(revive, live, spawned);
	});

	// If this regresses, a subagent parked by a build before spawn specs — its revive inputs in a
	// `subagent-revive-state` custom entry, its `session_init` without a spawn spec — can no longer be woken by
	// the build that reads spawn specs: its warm revive asks for a spec the transcript does not hold, and the
	// cold revive that answers it must rebuild the subagent from the `session_init` the older build wrote.
	it("revives a transcript an older build wrote, warm then cold, from its session_init", async () => {
		const cwd = makeTempDir("@pi-revive-older-build-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const lifecycle = AgentLifecycleManager.global();
		const coldRevivers = countColdRevivers(lifecycle, cwd);
		// The record as the older build left it: its revive inputs in a custom entry no reader of this build has.
		spawned.session.sessionManager.appendCustomEntry("subagent-revive-state", {
			options: { modelRole: "default" },
			prompt: { id: "prompt-blocks", agentSystemPrompt: "charter" },
			wake: { id: "prompt-blocks" },
			generation: 1,
		});
		await lifecycle.park("prompt-blocks");
		await dropSpawnSpecs(cwd);
		expect(await reviveRecords(cwd)).toEqual([]);

		// Woken: the warm revive finds no spec of its park and the lifecycle revives it cold, from the session_init.
		const warm = stubColdRevive();
		const revived = localSession(await lifecycle.ensureLive("prompt-blocks"));
		await expectColdReplay(warm, revived, spawned);
		expect(coldRevivers.count).toBe(1);

		// And the same transcript revives cold on its own, as the Agent Hub revives a transcript of an ended process.
		await lifecycle.park("prompt-blocks");
		expect((await reviveAndFollowUp(cwd)).system).toEqual(spawned.requests.at(-1)!);
		expect(await reviveRecords(cwd)).toEqual([]);
	});

	// If this regresses, a warm revive that fails before it builds the session (a `task.agentAccountPools` that does
	// not validate, a roster scan or an MCP follow that throws) leaves the transcript it reopened open: the store of
	// its older entries keeps a descriptor and its disk under the temporary directory until a collection, so a host
	// whose revives keep failing runs out of descriptors or disk.
	it.skipIf(!HAS_PROC_FD)(
		"closes the transcript it reopened when a warm revive fails before building the session",
		async () => {
			const cwd = makeTempDir("@pi-revive-early-failure-");
			const tmp = fs.realpathSync(makeTempDir("@pi-revive-early-failure-tmp-"));
			const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
			// A compaction past two large turns: reopening the transcript puts those turns in a store under os.tmpdir().
			const body = "x".repeat(4096);
			const manager = spawned.session.sessionManager;
			manager.appendMessage({ role: "user", content: [{ type: "text", text: `older ${body}` }], timestamp: 1 });
			manager.appendMessage({ role: "user", content: [{ type: "text", text: `old ${body}` }], timestamp: 2 });
			const keep = manager.appendMessage({ role: "user", content: [{ type: "text", text: "keep" }], timestamp: 3 });
			manager.appendCompaction(`summary ${body}`, undefined, keep, 1000);
			const lifecycle = AgentLifecycleManager.global();
			await lifecycle.park("prompt-blocks");

			vi.spyOn(os, "tmpdir").mockReturnValue(tmp);
			const open = SessionManager.open.bind(SessionManager);
			const reopened: { manager: SessionManager; descriptors: string[] }[] = [];
			vi.spyOn(SessionManager, "open").mockImplementation(async (...args) => {
				const opened = await open(...args);
				// Held here, so a collection cannot close what the revive leaves open.
				reopened.push({ manager: opened, descriptors: descriptorsUnder(tmp) });
				return opened;
			});
			vi.spyOn(accountPoolsModule, "validateAgentAccountPools").mockImplementation(() => {
				throw new Error("task.agentAccountPools does not validate");
			});
			await expect(lifecycle.ensureLive("prompt-blocks")).rejects.toThrow(
				"task.agentAccountPools does not validate",
			);
			expect({
				reopened: reopened.length,
				storeOpenAtReopen: (reopened[0]?.descriptors.length ?? 0) > 0,
				descriptorsAfterFailure: descriptorsUnder(tmp),
			}).toEqual({ reopened: 1, storeOpenAtReopen: true, descriptorsAfterFailure: [] });
		},
	);

	// If this regresses, a parked subagent whose transcript no longer holds the spawn spec its park knows (an edit of
	// the session file, a transcript rolled back to an older copy) comes back warm on a spec its park never saw,
	// paired with the model and the settings writes that park kept.
	it("revives cold when its transcript's spawn spec is not the one its park wrote", async () => {
		const cwd = makeTempDir("@pi-revive-dropped-inputs-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const lifecycle = AgentLifecycleManager.global();
		const coldRevivers = countColdRevivers(lifecycle, cwd);
		const { live } = await parkAndRevive(() => {});
		cfgContextPromotionEnabled.set(live, !cfgContextPromotionEnabled.get(live));
		await lifecycle.park("prompt-blocks");
		await editSpawnSpecs(cwd);
		expect(await reviveRecords(cwd)).toHaveLength(1);

		const revive = stubColdRevive();
		const revived = localSession(await lifecycle.ensureLive("prompt-blocks"));
		await expectColdReplay(revive, revived, spawned);
		expect(coldRevivers.count).toBe(1);
	});

	// If this regresses, a subagent whose transcript holds another subagent's spawn spec comes back as that other
	// subagent: on its spec, with its prompt and its tools. A transcript holds one only before its own newest
	// session_init: a seance fork keeps its source's session_init only as an inert `source_session_init` entry
	// (`SessionManager.forkFrom`), a `/tan` clone's plain fork keeps its source's and appends its own after it, the
	// own one a consult or a clone writes holds no spawn spec, and every later session_init copies the newest. So a
	// revive reads the newest session_init, never an older one's spec.
	it("revives as itself, never from another subagent's spawn spec its transcript holds", async () => {
		const sourceCwd = makeTempDir("@pi-revive-foreign-source-");
		await spawn(sourceCwd, subagentPrompt, spawnResponses(), undefined, undefined, undefined, "source charter");
		await AgentLifecycleManager.global().park("prompt-blocks");
		const sourceInit = await latestSessionInit(sourceCwd);
		const sourceSpec = sourceInit.spawnSpec;
		if (!isRecord(sourceSpec)) throw new Error("Expected the source subagent's spawn spec");
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.global().unregister("prompt-blocks");

		const cwd = makeTempDir("@pi-revive-foreign-inputs-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses());
		const lifecycle = AgentLifecycleManager.global();
		const coldRevivers = countColdRevivers(lifecycle, cwd);
		const manager = spawned.session.sessionManager;
		const own = extractSessionInit(manager.getEntries());
		if (!own) throw new Error("Expected the subagent's own session_init");
		// The source's session_init as a plain fork keeps it, and as a seance fork keeps it inert.
		manager.appendSessionInit({
			systemPrompt: sourceInit.systemPrompt as string[],
			task: sourceInit.task as string,
			tools: sourceInit.tools as string[],
			spawnSpec: sourceSpec as unknown as SubagentSpawnSpec,
		});
		manager.appendCustomEntry("source_session_init", sourceInit);
		// Then its own, newest and without a spawn spec, as a seance consult's or a `/tan` clone's spawn writes it.
		manager.appendSessionInit({ ...own, spawnSpec: undefined });
		await lifecycle.park("prompt-blocks");
		// The newest spec the transcript holds is the source's: a revive that took it would come back as the source.
		expect((await reviveRecords(cwd)).at(-1)).toEqual(sourceSpec);

		// The newest session_init holds no spec, so the warm revive goes cold, and the cold revive replays its own prompt.
		const revive = stubColdRevive();
		const revived = localSession(await lifecycle.ensureLive("prompt-blocks"));
		await expectColdReplay(revive, revived, spawned);
		expect(revive.cwd).toBe(cwd);
		expect(coldRevivers.count).toBe(1);
	});

	it("replays the base a before_agent_start override was built from when the base rebuilds in the request window", async () => {
		const cwd = makeTempDir("@pi-revive-override-window-");
		let batch = 1;
		const buildPrompt = (toolNames: string[]) => ["base", `batch ${batch}`, `tools: ${toolNames.join(",")}`];
		const appendPolicy = async (_session: AgentSession, systemPrompt: string[]) => [...systemPrompt, "policy"];
		let rebuildInWindow = false;
		const spawned = await spawn(cwd, buildPrompt, [...spawnResponses(), { content: ["next"] }], {
			beforeAgentStart: appendPolicy,
			// A rebuild between the hook and the request leaves the turn's override on the wire.
			beforeModelCall: async session => {
				if (!rebuildInWindow) return;
				rebuildInWindow = false;
				batch = 2;
				await session.refreshBaseSystemPrompt();
			},
		});
		rebuildInWindow = true;
		await spawned.session.prompt("next");
		await spawned.session.waitForIdle();
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 1", "tools: read,yield", "policy"]);
		await spawned.session.dispose();

		expect((await reviveAndFollowUp(cwd, { beforeAgentStart: appendPolicy })).system).toEqual(
			spawned.requests.at(-1)!,
		);
	});

	it("re-reads the contract after a same-path reload restores an older one", async () => {
		const cwd = makeTempDir("@pi-revive-same-path-reload-");
		let batch = 1;
		const buildPrompt = (toolNames: string[]) => ["base", `batch ${batch}`, `tools: ${toolNames.join(",")}`];
		const spawned = await spawn(cwd, buildPrompt, [
			...spawnResponses(),
			{ content: ["next"] },
			{ content: ["again"] },
		]);
		const sessionFile = path.join(cwd, "prompt-blocks.jsonl");
		await spawned.session.sessionManager.flush();
		const beforeBatch = await Bun.file(sessionFile).text();
		batch = 2;
		await spawned.session.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await spawned.session.prompt("next batch");
		await spawned.session.waitForIdle();
		// An older transcript, whose latest contract is the batch-1 one, is restored and reloaded.
		await spawned.session.sessionManager.flush();
		await Bun.write(sessionFile, beforeBatch);
		await spawned.session.reload();
		await spawned.session.prompt("again");
		await spawned.session.waitForIdle();
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		await spawned.session.dispose();

		const revived = await reviveAndFollowUp(cwd);
		expect(revived.system).toEqual(spawned.requests.at(-1)!);
		expect(revived.tools).toBe(spawned.toolRequests.at(-1)!);
	});

	it("keeps a finished child in the Agent Hub when startup extensions append many entries", async () => {
		const cwd = makeTempDir("@pi-revive-hub-prefix-");
		const parentFile = path.join(cwd, "parent.jsonl");
		await Bun.write(
			parentFile,
			`${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd })}\n`,
		);
		const childrenDir = path.join(cwd, "parent");
		fs.mkdirSync(childrenDir);
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			const sessionManager = options!.sessionManager!;
			// A session_start extension that records its own state on startup.
			const { session } = createRecordingSession(sessionManager, () => ["base"], spawnResponses(), {
				sessionStart: () => {
					for (let index = 0; index < 64; index++) sessionManager.appendCustomEntry("ext-state", { index });
				},
			});
			return { session } as CreateAgentSessionResult;
		});
		const result = await executorModule.runSubprocess({
			cwd,
			agent: { name: "task", description: "test", systemPrompt: "charter", source: "bundled" },
			task: "do work",
			index: 0,
			id: "prompt-blocks",
			settings: Settings.isolated(),
			// Holds no catalog: a park asks it for the model its session ran on, which this registry never held.
			// Nor any cooldown, which the model-call guard reads from it before each request.
			modelRegistry: {
				refresh: async () => {},
				find: () => undefined,
				selectorSuppression: () => undefined,
			} as unknown as ModelRegistry,
			enableLsp: false,
			sessionFile: parentFile,
			artifactsDir: childrenDir,
		});
		expect(result.exitCode, result.error).toBe(0);

		const restored = new AgentRegistry();
		await registerPersistedSubagents(restored, parentFile);
		expect(restored.get("prompt-blocks")?.status).toBe("parked");
	});
});

describe("buildWakeRelayBody", () => {
	// A wake turn can yield an artifact and then fail on a later provider call
	// (`finalizeRunResult` rewrites `<id>.md` on `hasYield`, and the error lane
	// does not exclude a prior yield). The observer seam cannot drive a real
	// yield, so pin the message contract here: the failure notice must report
	// the recorded artifact, never claim nothing was produced.
	it("reports the recorded artifact when a yielded turn then fails", () => {
		const result = {
			index: 0,
			id: "SmokeKid",
			agent: "scout",
			agentSource: "bundled",
			task: "follow up",
			exitCode: 1,
			output: "# Partial report\n\nrows written before the 402",
			stderr: "",
			truncated: false,
			durationMs: 1200,
			tokens: 0,
			requests: 2,
			error: "402 usage balance exhausted",
			outputPath: "/tmp/SmokeKid.md",
		} satisfies SingleResult;

		const body = buildWakeRelayBody({
			id: "SmokeKid",
			yielded: true,
			result,
			turnText: "",
			error: "[some-provider/some-model] 402 usage balance exhausted",
			aborted: false,
			abortReason: undefined,
			finalizeError: undefined,
			alreadyMessaged: false,
		});

		expect(body).toContain("Wake turn failed: [some-provider/some-model] 402 usage balance exhausted");
		expect(body).not.toContain("No answer was produced");
		expect(body).toContain("# Partial report");
		expect(body).toContain("history://SmokeKid");
	});

	describe("fail-closed revival", () => {
		function entryType(line: string): string | undefined {
			const parsed: { type?: string } = JSON.parse(line);
			return parsed.type;
		}

		async function entriesOfType(
			sessionFile: string,
			keep: (type: string | undefined) => boolean,
		): Promise<string[]> {
			return (await Bun.file(sessionFile).text())
				.split("\n")
				.filter(line => line.trim().length > 0 && keep(entryType(line)));
		}

		it("refuses a transcript that vanished between the peek and the locked open", async () => {
			const cwd = makeTempDir("@pi-revive-vanished-");
			const sessionFile = await createPersistedSession(cwd);
			const ref = createRef(sessionFile);
			// The factory's lock-free peek succeeds here; the file disappears
			// before the reviver takes the single-writer lock.
			const reviver = await createFactory(cwd)(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			await fs.promises.rm(sessionFile);

			await expect(reviver(ref)).rejects.toThrow(/ENOENT/);
			// Fail closed without minting: the missing path stays missing.
			expect(await Bun.file(sessionFile).exists()).toBe(false);
		});

		it("refuses a transcript deleted between open's snapshot read and its adoption", async () => {
			const cwd = makeTempDir("@pi-revive-stale-read-");
			const sessionFile = await createPersistedSession(cwd);
			const ref = createRef(sessionFile);
			const reviver = await createFactory(cwd)(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			// Delete the transcript from inside its own snapshot read: open()
			// has resolved loadSessionFile but has not adopted the snapshot
			// yet, so the reviver must fail closed on the fresh state instead
			// of reviving stale history. Single-shot: only the snapshot read
			// mutates, so the publish-time re-read observes the deletion.
			const originalReadText = FileSessionStorage.prototype.readText;
			const readTextSpy = vi.spyOn(FileSessionStorage.prototype, "readText").mockImplementationOnce(async function (
				this: FileSessionStorage,
				p: string,
			) {
				const text = await originalReadText.call(this, p);
				await fs.promises.rm(p);
				return text;
			});
			try {
				await expect(reviver(ref)).rejects.toThrow(/ENOENT/);
				// Fail closed without minting: the missing path stays missing.
				expect(await Bun.file(sessionFile).exists()).toBe(false);
			} finally {
				readTextSpy.mockRestore();
			}
		});

		it("refuses a transcript truncated to header+session_init without rewriting it", async () => {
			const cwd = makeTempDir("@pi-revive-truncated-");
			const sessionFile = await createPersistedSession(cwd);
			const truncated = `${(await entriesOfType(sessionFile, type => type === "session" || type === "session_init")).join("\n")}\n`;
			await Bun.write(sessionFile, truncated);
			const ref = createRef(sessionFile);
			const reviver = await createFactory(cwd)(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");

			await expect(reviver(ref)).rejects.toThrow(/no message history/);
			// The parked transcript is evidence, not scratch space: untouched.
			expect(await Bun.file(sessionFile).text()).toBe(truncated);
		});

		it("rebuilds the contract from the reopened file, not the stale peek capture", async () => {
			const cwd = makeTempDir("@pi-revive-contract-");
			const sessionFile = await createPersistedSession(cwd);
			const ref = createRef(sessionFile);
			const reviver = await createFactory(cwd)(ref);
			if (!reviver) throw new Error("Expected a persisted reviver");
			// The file is replaced after the peek: same messages, no session_init.
			const withoutInit = `${(await entriesOfType(sessionFile, type => type !== "session_init")).join("\n")}\n`;
			await Bun.write(sessionFile, withoutInit);

			await expect(reviver(ref)).rejects.toThrow(/no persisted session contract/);
			expect(await Bun.file(sessionFile).text()).toBe(withoutInit);
		});
	});

	it("stops the depth walk at any unregistered family root, not just the literal MAIN_AGENT_ID", async () => {
		AgentRegistry.resetGlobalForTests();
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TASK_AGENT], projectAgentsDir: null });
		const cwd = makeTempDir("@pi-revive-acp-depth-");
		const mainChildFile = await createPersistedSession(cwd);
		const acpChildFile = await createPersistedSession(cwd);
		const acpGrandchildFile = await createPersistedSession(cwd);
		const capturedDepths: Record<string, number> = {};
		const revivedSessions: Record<string, ToolSession> = {};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const agentId = options?.agentId ?? "?";
			capturedDepths[agentId] = options?.taskDepth ?? -1;
			// A full `ToolSession`, not just the constructor args the mock
			// received: `resolveEffectiveSubagentPolicy` below reads the
			// revived session's OWN `taskDepth` field, exactly like the real
			// spawn-preflight path does, so this proves the depth cold revival
			// computed actually gates that agent's own descendant spawns —
			// not merely that some number was passed to `createAgentSession`.
			const session = {
				...createRevivedSession([]).session,
				cwd,
				hasUI: false,
				taskDepth: options?.taskDepth ?? 0,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated({ "task.maxRecursionDepth": 2 }),
			} as unknown as AgentSession;
			revivedSessions[agentId] = session as unknown as ToolSession;
			return { session } as CreateAgentSessionResult;
		});

		// Direct child of the literal "Main" root (`createRef` defaults `parentId` to `MAIN_AGENT_ID`).
		const mainRef = createRef(mainChildFile);
		const mainReviver = await createFactory(cwd)(mainRef);
		if (!mainReviver) throw new Error("Expected a persisted reviver");
		await mainReviver(mainRef);

		// Direct child of an ACP top-level session id — never itself an AgentRef
		// (only subagents/advisors are registered), matching main.ts's `acp:<session-id>`.
		const acpRootId = "acp:test-session";
		const acpChildRef: AgentRef = { ...createRef(acpChildFile), id: "AcpChild", parentId: acpRootId };
		AgentRegistry.global().register({
			id: acpChildRef.id,
			displayName: acpChildRef.displayName,
			kind: "sub",
			parentId: acpRootId,
			session: null,
			sessionFile: acpChildFile,
			status: "parked",
		});
		const acpFactory = createFactory(cwd, undefined, { rootAgentId: acpRootId });
		const acpChildReviver = await acpFactory(acpChildRef);
		if (!acpChildReviver) throw new Error("Expected a persisted reviver");
		await acpChildReviver(acpChildRef);

		// Grandchild: parented to the ACP-rooted direct child, not to the ACP
		// root itself — must land one level deeper than its parent, exactly
		// like a MAIN_AGENT_ID-rooted grandchild would.
		const acpGrandchildRef: AgentRef = {
			...createRef(acpGrandchildFile),
			id: "AcpGrandchild",
			parentId: acpChildRef.id,
		};
		const acpGrandchildReviver = await acpFactory(acpGrandchildRef);
		if (!acpGrandchildReviver) throw new Error("Expected a persisted reviver");
		await acpGrandchildReviver(acpGrandchildRef);

		expect(capturedDepths["persisted-restricted"]).toBe(1);
		expect(capturedDepths.AcpChild).toBe(1);
		expect(capturedDepths.AcpGrandchild).toBe(2);

		// The consumer-visible contract these depths exist to protect: a direct
		// ACP child (depth 1, below the default max of 2) can still spawn its
		// own child through the SAME effective-policy path a real `task` tool
		// call resolves against, while THAT child's own child (depth 2, at the
		// max) is refused. Asserting on `capturedDepths` alone would keep
		// passing even if this wiring broke — the depth computed at revival
		// time never actually reached the gate a real spawn checks.
		await expect(
			resolveEffectiveSubagentPolicy({
				session: revivedSessions.AcpChild,
				invocationKind: "task",
				assignment: "spawn a further child",
			}),
		).resolves.toMatchObject({ agentName: "task" });
		await expect(
			resolveEffectiveSubagentPolicy({
				session: revivedSessions.AcpGrandchild,
				invocationKind: "task",
				assignment: "spawn a further child",
			}),
		).rejects.toThrow("Cannot spawn another agent at task depth 2; maximum depth is 2.");
		AgentRegistry.resetGlobalForTests();
	});

	it("counts an unregistered intermediate parent toward revive depth instead of treating it as the root", async () => {
		// A parent whose own persisted scan skipped registering it (an
		// incomplete mid-spawn stub the scan recurses past without adding to
		// the registry — see registerPersistedSubagentsFromDir's
		// `metadata.incomplete` branch) still occupied a real generation in
		// the family tree. `registry.get(parentId)` returning nothing for
		// that id must not be conflated with reaching the family root the
		// way an ACP top-level id correctly is: the walk has to count that
		// gap before giving up, or a descendant beneath a never-registered
		// stub silently skips a depth level and can out-spawn
		// `task.maxRecursionDepth`.
		AgentRegistry.resetGlobalForTests();
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TASK_AGENT], projectAgentsDir: null });
		const cwd = makeTempDir("@pi-revive-missing-parent-depth-");
		const grandchildFile = await createPersistedSession(cwd);
		const capturedDepths: Record<string, number> = {};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedDepths[options?.agentId ?? "?"] = options?.taskDepth ?? -1;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const rootId = "acp:missing-parent-root";
		// "UnregisteredStub" is never registered: it stands in for the
		// incomplete session file the scan skipped, unlike the sibling test's
		// `acpChildRef`, which IS registered.
		const grandchildRef: AgentRef = { ...createRef(grandchildFile), id: "Grandchild", parentId: "UnregisteredStub" };
		const factory = createFactory(cwd, undefined, { rootAgentId: rootId });
		const reviver = await factory(grandchildRef);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(grandchildRef);

		// 1 (self) + 1 for the unregistered stub the walk must still count,
		// not 1: the old depth-1 result is exactly what let a revived agent
		// below a mid-spawn stub spawn one level deeper than its real
		// position in the persisted tree allows.
		expect(capturedDepths.Grandchild).toBe(2);
		AgentRegistry.resetGlobalForTests();
	});

	it("strips the collision-disambiguating owner qualifier from parentTaskPrefix while keeping the registry key qualified", async () => {
		const cwd = makeTempDir("@pi-revive-qualified-prefix-");
		const sessionFile = await createPersistedSession(cwd);
		let capturedOptions: CreateAgentSessionOptions | undefined;
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			capturedOptions = options;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		// Mirrors `registerPersistedSubagentsFromDir`'s collision handling: two
		// unrelated ACP sessions each persisted a child named "Worker", so the
		// second one's registry key is `qualifyPersistedAgentId(owner, "Worker")`.
		const ownerId = "AcpSessionB";
		const bareId = "Worker";
		const ref: AgentRef = {
			...createRef(sessionFile),
			id: qualifyPersistedAgentId(ownerId, bareId),
			parentId: ownerId,
		};
		const reviver = await createFactory(cwd)(ref);
		if (!reviver) throw new Error("Expected a persisted reviver");
		await reviver(ref);

		// The registry key stays qualified (needed for lookup/CAS on `ref.id`),
		// but the naming basis handed to `AgentOutputManager` for any FUTURE
		// descendant this revived agent spawns must be the bare id — otherwise
		// `runSubprocess` writes descendants under an `${ownerId}/`-prefixed
		// directory the persisted-agent scan never looks inside.
		expect(capturedOptions?.agentId).toBe(qualifyPersistedAgentId(ownerId, bareId));
		expect(capturedOptions?.parentTaskPrefix).toBe(bareId);
	});
});
