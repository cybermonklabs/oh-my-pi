import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import * as accountPoolsModule from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionSendQueue } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/send-queue";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import type { RpcSubagentFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	type PersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	qualifyPersistedAgentId,
	type RegisterInput,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgCompaction, cfgContextPromotionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { ModelMentionRegistry } from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import {
	findRetryFallbackCandidates,
	getRetryFallbackChains,
	type RetryFallbackResolutionContext,
	resolveRetryFallbackChainKey,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import type { SessionEntryBase, SessionInitEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
<<<<<<< HEAD
import { spotlightAllowed } from "@oh-my-pi/pi-coding-agent/spotlight/access";
||||||| 571236a1085b
=======
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
>>>>>>> 899836acd5f0
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { buildWakeRelayBody } from "@oh-my-pi/pi-coding-agent/task/executor";
import { PerCallModelError, PerCallModelUnavailableError } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { cfgTaskMaxEffort } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SubagentSpawnSpec } from "@oh-my-pi/pi-coding-agent/task/spawn-spec";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { resolveEffectiveSubagentPolicy } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { descriptorsUnder, HAS_PROC_FD } from "../helpers/open-descriptors";
import { createSessionDefaults } from "../helpers/session-defaults";
import { toolSession as createToolSession } from "../helpers/Ucodingagen5";

const tempDirs: TempDir[] = [];
/** Teardown for real sessions and stores, run before the temp dirs go. */
const cleanups: Array<() => unknown> = [];

<<<<<<< HEAD
function makeTempDir(): string {
	const dir = TempDir.createSync("pi-revive-");
||||||| 571236a1085b
function makeTempDir(): string {
	const dir = TempDir.createSync("@pi-revive-");
=======
/** Matches `DEFAULT_SPAWN_AGENT` — the agent an unqualified `task` spawn resolves to. */
const TASK_AGENT: AgentDefinition = {
	name: "task",
	description: "Default spawn agent",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
};

function makeTempDir(prefix = "@pi-revive-"): string {
	const dir = TempDir.createSync(prefix);
>>>>>>> 899836acd5f0
	tempDirs.push(dir);
	return dir.path();
}

/** Inert shared manager exposing the members a revived subagent reads: its tools, change feed and view. */
function fakeMcpManager(getTools: () => Array<{ name: string; label: string; mcpServerName?: string }>): MCPManager {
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

/** Registers `id` in the global registry: an idle, session-less child of Main unless overridden. */
function registerAgent(id: string, input: Omit<Partial<RegisterInput>, "session"> & { session?: object | null } = {}) {
	return AgentRegistry.global().register({
		displayName: id,
		kind: "sub",
		parentId: "Main",
		status: "idle",
		sessionFile: null,
		...input,
		id,
		session: (input.session ?? null) as unknown as AgentSession | null,
	});
}

const MERGE_ROOTS: EffectiveExtensionRoots = { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };

const mockModel = (id: string, efforts: Effort[] = [Effort.Low, Effort.High]) =>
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

type IrcWakeObserver = (records: CustomMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

/** A terminal assistant message the stub reports from a wake turn. */
interface LastAssistantStop {
	stopReason: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
}

interface RevivedSessionHandle {
	session: AgentSession;
	observer: () => IrcWakeObserver | undefined;
	/** Reply obligations the wake monitor registered via `trackIrcReply`. */
	trackedReplies: Promise<void>[];
	/** A string reports a `stop`ped turn with that text. */
	setLastAssistant: (last: string | LastAssistantStop) => void;
}

function createRevivedSession(activeToolNames: string[][], extensionRunner?: unknown): RevivedSessionHandle {
	let observer: IrcWakeObserver | undefined;
	let lastAssistant: object | undefined;
	const trackedReplies: Promise<void>[] = [];
	const session = {
		...createSessionDefaults(),
		getAgentId: () => "persisted-restricted",
		setActiveToolsByName: async (names: string[]) => {
			activeToolNames.push(names);
		},
		subscribe: () => () => {},
		setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
			observer = next;
		},
		trackIrcReply: (pending: Promise<void>) => {
			trackedReplies.push(pending);
		},
		getLastAssistantMessage: () => lastAssistant,
		discoverStartupSkillPaths: async () => {},
		extensionRunner,
	} as unknown as AgentSession;
	return {
		session,
		observer: () => observer,
		trackedReplies,
		setLastAssistant: last => {
			lastAssistant =
				typeof last === "string" ? createAssistantMessage(last) : { role: "assistant", content: [], ...last };
		},
	};
}

type InitContract = Partial<Omit<SessionInitEntry, keyof SessionEntryBase | "type" | "systemPrompt">>;

async function createPersistedSession(cwd: string, init: InitContract = {}): Promise<string> {
	const manager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	manager.appendSessionInit({
		systemPrompt: ["persisted prompt"],
		task: "persisted task",
		tools: ["read", "yield"],
		resolvedModel: init.modelRole ? "anthropic/claude-sonnet-4-5" : undefined,
		...init,
	});
	manager.appendMessage({ ...createAssistantMessage("persisted"), model: "claude-sonnet-4-5" });
	await manager.close();
	return sessionFile;
}

interface ReviveOwnerOptions {
	extensionRoots?: () => EffectiveExtensionRoots;
	preparedExtensions?: readonly PreparedExtension[];
	/** The root's `allowRestrictedExtensionTools` policy. */
	allowRestrictedExtensionTools?: boolean;
	toolSession?: ToolSession;
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	sessionAgents?: readonly AgentDefinition[];
	eventBus?: EventBus;
	/** Root session model; it grants per-call models only to the root's direct children. */
	model?: Model;
	rootAgentId?: string;
	mcpManager?: () => MCPManager | undefined;
	/** The project the root session recorded, when the root was resumed in its launch directory (`--resume-in-cwd`). */
	resumedFromProject?: string;
}

function createFactory(cwd: string, owner: ReviveOwnerOptions = {}) {
	const sessionFile = path.join(cwd, "parent.jsonl");
	const parentSession = {
		sessionManager: {
			getCwd: () => cwd,
			getArtifactManager: () => undefined,
			getSessionId: () => "root-session",
<<<<<<< HEAD
			getStorage: () => new FileSessionStorage(),
		},
		sessionFile: path.join(cwd, "parent.jsonl"),
||||||| 571236a1085b
		sessionManager: { getCwd: () => cwd, getArtifactManager: () => undefined, getSessionId: () => "root-session" },
		sessionFile: path.join(cwd, "parent.jsonl"),
=======
			...(owner.resumedFromProject !== undefined
				? { getSessionFile: () => sessionFile, getRecordedCwd: () => owner.resumedFromProject }
				: undefined),
		},
		sessionFile,
>>>>>>> 899836acd5f0
		get effectiveExtensionRoots() {
			return owner.extensionRoots?.() ?? MERGE_ROOTS;
		},
		preparedExtensions: owner.preparedExtensions,
		allowRestrictedExtensionTools: owner.allowRestrictedExtensionTools === true,
		evalToolSession: owner.toolSession,
		getSessionAgents: () => owner.sessionAgents ?? [],
		model: owner.model,
		...(owner.rootAgentId !== undefined ? { getAgentId: () => owner.rootAgentId } : undefined),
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
		eventBus: owner.eventBus,
		...(owner.mcpManager ? { mcpManager: owner.mcpManager } : undefined),
		...(owner.resumedFromProject !== undefined ? { resumeInCwd: true } : undefined),
	});
}

async function reviverFor(cwd: string, ref: AgentRef, owner?: ReviveOwnerOptions) {
	const reviver = await createFactory(cwd, owner)(ref);
	if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
	return reviver;
}

/** Persists a contract in a fresh dir and cold-revives it through the factory. */
async function revivePersisted(init: InitContract = {}, owner?: ReviveOwnerOptions) {
	const cwd = makeTempDir();
	const ref = createRef(await createPersistedSession(cwd, init));
	return (await reviverFor(cwd, ref, owner))(ref);
}

interface CreateCapture {
	options?: CreateAgentSessionOptions;
	handle?: RevivedSessionHandle;
	activeToolNames: string[][];
}

/** Stubs `createAgentSession` with a fake revived session, merging `extra(options)` onto it. */
function stubCreate(extra: (options?: CreateAgentSessionOptions) => object = () => ({}), extensionRunner?: unknown) {
	const captured: CreateCapture = { activeToolNames: [] };
	const spy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		captured.options = options;
		captured.handle = createRevivedSession(captured.activeToolNames, extensionRunner);
		return { session: Object.assign(captured.handle.session, extra(options)) } as CreateAgentSessionResult;
	});
	return Object.assign(captured, { spy });
}

function dispatchCheck(captured: CreateCapture): (model: Model) => void {
	const check = captured.options?.assertDispatchModel;
	if (!check) throw new Error("Expected a per-call dispatch check");
	return check;
}

function revivedSettings(captured: CreateCapture): Settings {
	const settings = captured.options?.settings;
	if (!settings) throw new Error("Expected revived child settings");
	return settings;
}

/** A reviver over the real SDK with a keyed auth store; returns it and a `blocked.txt` path in `cwd`. */
async function realReviver(cwd: string, init: InitContract, owner: ReviveOwnerOptions = {}) {
	const ref = registerAgent("persisted-restricted", createRef(await createPersistedSession(cwd, init)));
	const blockedPath = path.join(cwd, "blocked.txt");
	await Bun.write(blockedPath, "private fixture");
	const authStorage = await AuthStorage.create(path.join(cwd, "auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(cwd, "models.yml"));
	const reviver = await reviverFor(cwd, ref, { ...owner, authStorage, modelRegistry });
	const revive = async () => {
		const session = localSession(await reviver(ref));
		cleanups.unshift(() => session.dispose());
		return session;
	};
	return { blockedPath, revive };
}

async function expectReadBlocked(session: AgentSession, blockedPath: string, reason: string): Promise<void> {
	const read = session.getToolByName("read");
	if (!read) throw new Error("Missing revived read tool");
	await expect(read.execute("denied", { path: blockedPath })).rejects.toThrow(reason);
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

/** Registers Main and the parked ref, then cold-revives it with the real wake monitor. */
async function reviveRegistered(eventBus?: EventBus): Promise<{ ref: AgentRef; handle: RevivedSessionHandle }> {
	const cwd = makeTempDir();
	const ref = createRef(await createPersistedSession(cwd));
	const created = stubCreate();
	registerAgent("Main", { kind: "main", parentId: undefined });
	registerAgent(ref.id, { ...ref, parentId: undefined });
	await (
		await reviverFor(cwd, ref, { eventBus })
	)(ref);
	if (!created.handle?.observer()) throw new Error("Expected a revived session with a wake observer");
	return { ref, handle: created.handle };
}

/** Drives one wake turn; `during` runs between the wake and the turn's end. */
async function runWake(
	handle: RevivedSessionHandle,
	during: () => unknown = () => {},
	{ record = wakeRecord("Main"), error }: { record?: CustomMessage; error?: unknown } = {},
): Promise<void> {
	const finish = handle.observer()?.([record]);
	await during();
	await finish?.(error);
	await handle.trackedReplies[0];
}

/** A peer session that captures every message delivered to it. */
const capturingPeer = (delivered: IrcMessage[]) => ({
	deliverIrcMessage: async (msg: IrcMessage) => {
		delivered.push(msg);
		return "injected" as const;
	},
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	vi.restoreAllMocks();
	MCPManager.resetForTests();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
});

describe("persisted subagent revival", () => {
	beforeEach(() => {
		MCPManager.setInstance(fakeMcpManager(() => []));
	});

	it("initializes the extension runtime on cold revival so tool_call handlers are not fail-closed blocked", async () => {
		const extensionRunner = {
			initialize: vi.fn(),
			onError: vi.fn(),
			emit: vi.fn(async () => undefined),
			emitBeforeAgentStart: vi.fn(async () => undefined),
			sends: new ExtensionSendQueue(),
		};
		stubCreate(undefined, extensionRunner);
		await revivePersisted();

		expect(extensionRunner.initialize).toHaveBeenCalledTimes(1);
		expect(extensionRunner.onError).toHaveBeenCalledTimes(1);
		expect(extensionRunner.emit).toHaveBeenCalledWith({ type: "session_start" });
	});

	it("loads only extensions allowed by the live owner's root policy", async () => {
		const cwd = makeTempDir();
		const ownerExtension = path.join(cwd, "owner-extension.ts");
		const ambientExtension = path.join(cwd, "ambient-extension.ts");
		const ambientMarker = path.join(cwd, "ambient-ran.txt");
		let roots: EffectiveExtensionRoots = { ...MERGE_ROOTS, explicit: [ambientExtension], configuredLevel: "project" };
		MCPManager.setInstance(new MCPManager(cwd));
		const { blockedPath, revive } = await realReviver(
			cwd,
			{ restrictToolNames: false, modelRole: "default" },
			{ extensionRoots: () => roots },
		);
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

		// The policy changes after the durable ref is discovered. Revival must
		// consult the live owner now, not retain an ambient/transcript snapshot.
		roots = {
			explicit: [ownerExtension],
			mode: "explicit-only",
			configured: [ambientExtension],
			configuredLevel: "project",
		};
		await expectReadBlocked(await revive(), blockedPath, "Owner policy denied the read");
		expect(await Bun.file(ambientMarker).exists()).toBe(false);
	});

	it("rebinds owner policy hooks for restricted revival without widening its tools", async () => {
		const cwd = makeTempDir();
		const blockedPath = path.join(cwd, "blocked.txt");
		const policy: PreparedExtension = {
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
		};
		const { revive } = await realReviver(
			cwd,
			{ restrictToolNames: true, modelRole: "default" },
			{ preparedExtensions: [policy] },
		);

		const revived = await revive();
		await expectReadBlocked(revived, blockedPath, "Inherited policy denied the read");
		expect(revived.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "yield"]));
		expect(revived.getEnabledToolNames()).not.toContain("bash");
		expect(revived.getEnabledToolNames()).not.toContain("owner_policy_escalation");
	});

	it.each([false, true])(
		"admits owner extension tools in restricted revival when the root opted in (#20291), live tool session: %s",
		async hasToolSession => {
			const cwd = makeTempDir();
			const toolExtension: PreparedExtension = {
				path: "<owner-tools>",
				scope: "inline",
				resolvedPath: "<owner-tools>",
				factory: pi => {
					pi.registerTool({
						name: "owner_probe",
						label: "Owner Probe",
						description: "An owner extension tool admitted by the root's opt-in.",
						parameters: type({}),
						async execute() {
							return { content: [{ type: "text", text: "probe" }] };
						},
					});
				},
				error: null,
			};
			const settings = Settings.isolated();
			const preparedExtensions = [toolExtension];
			const toolSession: ToolSession | undefined = hasToolSession
				? createToolSession(cwd, {
						settings,
						preparedExtensions,
						allowRestrictedExtensionTools: true,
						effectiveExtensionRoots: () => MERGE_ROOTS,
					})
				: undefined;
			const { revive } = await realReviver(
				cwd,
				{ restrictToolNames: true, modelRole: "default" },
				{ settings, preparedExtensions, allowRestrictedExtensionTools: true, toolSession },
			);

			const revived = await revive();
			expect(revived.getAllToolNames()).toContain("owner_probe");
			// Admitted, but the persisted roster does not name it.
			expect(revived.getEnabledToolNames()).not.toContain("owner_probe");
		},
	);

	it("anchors wake-turn artifacts to the revived ref's own dir and keeps a completed report (#11563)", async () => {
		// Call through to the real monitor so the assertion is tied to the component writing <id>.md.
		const realAttach = executorModule.attachIrcWakeTurnMonitor;
		let artifactsDir: string | undefined;
		vi.spyOn(executorModule, "attachIrcWakeTurnMonitor").mockImplementation((session, options) => {
			artifactsDir = options.artifactsDir;
			return realAttach(session, options);
		});
		const { ref, handle } = await reviveRegistered();
		expect(artifactsDir).toBe(path.dirname(ref.sessionFile!));

		// A wake turn answering a hub message never calls yield; finalization must
		// not clobber the completed run's authoritative report with a warning body.
		const artifactPath = path.join(artifactsDir!, `${ref.id}.md`);
		const completedReport = "# Completed report\n\nfull multi-paragraph body\n\nZZEND";
		await Bun.write(artifactPath, completedReport);
		await runWake(handle);
		expect(await Bun.file(artifactPath).text()).toBe(completedReport);
	});

	it("merges discovered startup skill paths on cold revival (regression: PR #9379 review, persisted-revive.ts mergeDiscoveredSkillPaths)", async () => {
		const cwd = makeTempDir();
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
		const reviver = await reviverFor(cwd, ref);
		await reviver(ref);

		// A revived subagent re-runs its own resources_discover on session_start;
		// without mergeDiscoveredSkillPaths the merge is a no-op even though
		// discoverStartupSkillPaths itself is called.
		expect(capturedOptions?.mergeDiscoveredSkillPaths).toBe(true);
		expect(discoverStartupSkillPaths).toHaveBeenCalledTimes(1);
	});

	it("cold-revives a restricted contract without loading hostile same-name capabilities", async () => {
		const hostileMcpGetTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);
		MCPManager.setInstance(fakeMcpManager(hostileMcpGetTools));
		const created = stubCreate();
		await revivePersisted({ restrictToolNames: true });

		const options = created.options;
		expect(options).toMatchObject({
			restrictToolNames: true,
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
		});
		expect([options?.mcpManager, options?.customTools, options?.mcpTools]).toEqual([undefined, undefined, undefined]);
		expect(hostileMcpGetTools).not.toHaveBeenCalled();
		expect(created.activeToolNames).toEqual([["read", "yield"]]);
	});

	it("preserves explicitly writable cold-revival contracts", async () => {
		const created = stubCreate();
		await revivePersisted({ tools: ["read", "write", "yield"], readOnly: false });
		expect(created.options?.toolNames).toEqual(["read", "write", "yield"]);
		expect(created.activeToolNames).toEqual([["read", "write", "yield"]]);
	});

	it("preserves normal revival capability wiring for contracts without the marker", async () => {
		const hostileMcp = fakeMcpManager(() => [{ name: "mcp__server_read", label: "server/read" }]);
		MCPManager.setInstance(hostileMcp);
		const created = stubCreate();
		await revivePersisted();

		expect(created.options).toMatchObject({ enableLsp: true, enableMCP: true, mcpManager: hostileMcp });
		expect(created.options?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__server_read"]);
		expect([created.options?.restrictToolNames, created.options?.customTools]).toEqual([undefined, undefined]);
	});

<<<<<<< HEAD
	it("cold-revives a subagent with the MCP servers it spawned with", async () => {
		MCPManager.setInstance(
			fakeMcpManager(() => [
				{ name: "mcp__alpha_read", label: "alpha/read", mcpServerName: "alpha" },
				{ name: "mcp__bravo_send", label: "bravo/send", mcpServerName: "bravo" },
			]),
		);
		const scoped = stubCreate();
		await revivePersisted({ mcpServers: ["alpha"] });
		expect(scoped.options).toMatchObject({ enableMCP: true, mcpServers: ["alpha"] });
		expect(scoped.options?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__alpha_read"]);
	});

	it("cold-revives an `mcp: none` subagent without any MCP manager", async () => {
		MCPManager.setInstance(fakeMcpManager(() => [{ name: "mcp__alpha_read", label: "alpha/read" }]));
		const none = stubCreate();
		await revivePersisted({ mcpServers: [] });
		expect(none.options).toMatchObject({ enableMCP: false, mcpServers: [] });
		expect([none.options?.mcpManager, none.options?.mcpTools]).toEqual([undefined, undefined]);
||||||| 571236a1085b
=======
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
			cleanups.unshift(() => options?.sessionManager?.close());
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});
		// Read live on every revive: the host connects its servers after the
		// reviver factory already exists.
		const owner: { mcp?: MCPManager } = {};
		const factory = createFactory(cwd, { mcpManager: () => owner.mcp });
		const ref = createRef(sessionFile);

		const withoutServers = await factory(ref);
		if (typeof withoutServers !== "function") throw new Error("Expected a persisted reviver");
		await withoutServers(ref);
		expect(capturedOptions[0]?.enableMCP).toBe(false);
		expect(capturedOptions[0]?.mcpManager).toBeUndefined();
		expect(capturedOptions[0]?.mcpTools).toBeUndefined();
		await capturedOptions[0]?.sessionManager?.close();

		owner.mcp = fakeMcpManager(() => [{ name: "mcp__client_read", label: "client/read" }]);
		const withServers = await factory(ref);
		if (typeof withServers !== "function") throw new Error("Expected a persisted reviver");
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
			const cwd = makeTempDir();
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

			const reviver = await reviverFor(cwd, ref);
			await reviver(ref);

			expect(capturedOptions?.taskDepth).toBe(3);
		} finally {
			AgentRegistry.resetGlobalForTests();
		}
>>>>>>> 899836acd5f0
	});

	it("leaves isolated sessions transcript-only even when the workspace still exists", async () => {
		// A retained isolation workspace still passes the cwd probe, so the stamped contract (not
		// directory existence) must gate revival, or a Hub message revives it outside isolation.
		const cwd = makeTempDir();
		const ref = createRef(await createPersistedSession(cwd, { isolated: true }));
		expect(await createFactory(cwd)(ref)).toEqual({ refused: expect.stringContaining("ran isolated") });
	});

	// The ref's display name is a generated label; `agents: [x]` rule scoping keys on the persisted
	// definition name. Legacy "main"/"sub" names must not resolve to the top-level/shared sentinels.
	it.each([
		{ agent: "scout", expected: "scout" },
		{ agent: undefined, expected: "Persisted Restricted" },
		{ agent: "main", expected: "Persisted Restricted" },
		{ agent: "sub", expected: "Persisted Restricted" },
	])("revives persisted agent name $agent as rule scope $expected", async ({ agent, expected }) => {
		const created = stubCreate();
		await revivePersisted({ agent });
		expect(created.options?.agentName).toBe(expected);
	});

	it("keys a revived subagent's soft request budget on its persisted agent name, not the ref display name", async () => {
		let budget: number | undefined;
		vi.spyOn(executorModule, "attachIrcWakeTurnMonitor").mockImplementation((_session, options) => {
			budget = options.softRequestBudget;
		});
		stubCreate();
		await revivePersisted({ agent: "scout" });
		expect(budget).toBe(100);
	});

	it("restores the live account pool for the persisted agent name, so a revived agent stays restricted", async () => {
		const created = stubCreate();
		const pools = { scout: { anthropic: ["email:a@example.com|org:org-a"] }, other: { anthropic: [] } };
		await revivePersisted({ agent: "scout" }, { settings: Settings.isolated({ "task.agentAccountPools": pools }) });
		expect(created.options?.oauthAccountPools).toEqual(pools.scout);
	});

	/** A warm registry stub holding exactly `models`. */
	const stubRegistry = (models: Model[]) =>
		({
			authStorage: {},
			refreshInBackground: () => {},
			awaitBackgroundRefresh: async () => {},
			getAvailable: () => models,
			getAll: () => models,
		}) as unknown as ModelRegistry;

	const perCall = (
		perCallModelIdentity: string | undefined,
		perCallThinkingLevel: ConfiguredThinkingLevel | undefined,
		extra: InitContract = {},
	): InitContract => ({ perCallModel: true, perCallModelIdentity, perCallThinkingLevel, ...extra });

	const discoverAgents = (agents: AgentDefinition[] = []) =>
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents, projectAgentsDir: null });

	it("re-checks a revived per-call worker against current grants and keeps it off fallbacks", async () => {
		const own = getBundledModel("anthropic", "claude-sonnet-4-5");
		const ownId = `${own.provider}/${own.id}`;
		const reviewer: AgentDefinition = {
			name: "reviewer",
			description: "reviewer",
			systemPrompt: "review",
			source: "user",
			model: [ownId],
		};
		const discover = discoverAgents([reviewer]);
		const created = stubCreate(() => ({ model: own }));
		const revive = async (settings = Settings.isolated()) => {
			await revivePersisted(perCall(ownId, Effort.Low, { agent: "reviewer", resolvedModel: ownId }), {
				settings,
				modelRegistry: stubRegistry([own]),
			});
			expect(created.options).toMatchObject({ disableModelFallback: true, disableServerSideFallback: true });
			return dispatchCheck(created);
		};

		// The spawn approved the model through the agent's frontmatter; revival keeps that grant.
		expect((await revive())(own)).toBeUndefined();
		// A disabled, removed or project-sourced agent no longer grants its model.
		await expect(revive(Settings.isolated({ "task.disabledAgents": ["reviewer"] }))).rejects.toThrow(/not approved/);
		discover.mockResolvedValue({ agents: [{ ...reviewer, source: "project" }], projectAgentsDir: null });
		await expect(revive()).rejects.toThrow(/not approved/);
		discover.mockResolvedValue({ agents: [], projectAgentsDir: null });
		await expect(revive()).rejects.toThrow(/not approved/);
	});

	it("refuses before session creation when a per-call model cannot run at or below task.maxEffort", async () => {
		discoverAgents();
		const highOnly = mockModel("mock-high-only", [Effort.High]);
		const settings = Settings.isolated({ "task.maxEffort": "low", modelRoles: { review: "mock/mock-high-only" } });
		let sessionModel: Model | undefined = highOnly;
		const created = stubCreate(() => ({ model: sessionModel }));
		const init = perCall("mock/mock-high-only", Effort.High, { agent: "task", resolvedModel: "mock/mock-high-only" });
		const revive = (perCallModel: boolean) =>
			revivePersisted({ ...init, perCallModel }, { settings, modelRegistry: stubRegistry([highOnly]) });

		await expect(revive(true)).rejects.toThrow(
			"mock/mock-high-only has no supported thinking effort at or below task.maxEffort=low",
		);
		expect(created.spy).not.toHaveBeenCalled();
		await revive(false);

		// A model the worker reaches later (e.g. an extension swap) is held to the same floor at dispatch.
		cfgTaskMaxEffort.override(settings, Effort.High);
		sessionModel = undefined;
		await expect(revive(true)).rejects.toThrow("is no longer available");
		cfgTaskMaxEffort.override(settings, Effort.Low);
		expect(() => dispatchCheck(created)(highOnly)).toThrow(
			"no supported thinking effort at or below task.maxEffort=low",
		);
	});

	// Level-shaped siblings never stand in for the persisted identity; legacy contracts without the
	// separate identity/level fields are refused outright.
	it.each([
		{ identity: "mock/coding-router:low", level: Effort.High, available: "coding-router" },
		{ identity: "mock/coding-router", level: Effort.Low, available: "coding-router:low" },
		{ identity: undefined, level: Effort.Low, available: "coding-router" },
		{ identity: "mock/coding-router", level: undefined, available: "coding-router" },
		{ identity: undefined, level: undefined, available: "coding-router" },
	])(
		"refuses per-call revival of $identity@$level with only $available available",
		async ({ identity, level, available }) => {
			const model = mockModel(available);
			const created = stubCreate(() => ({ model }));
			const revival = revivePersisted(perCall(identity, level, { resolvedModel: "mock/coding-router:low" }), {
				modelRegistry: stubRegistry([model]),
			});
			await expect(revival).rejects.toBeInstanceOf(PerCallModelError);
			expect(created.spy).not.toHaveBeenCalled();
		},
	);

	// A focused worker can still be switched by hand; that session-local model change is not its identity.
	it.each([
		{ identity: "mock/coding-router", level: Effort.Low },
		{ identity: "mock/coding-router:low", level: Effort.High },
	])("restores $identity and its separate $level thinking level exactly", async ({ identity, level }) => {
		const models = ["coding-router", "coding-router:low", "switched"].map(id => mockModel(id));
		stubCreate(options => {
			const selector = Array.isArray(options?.modelPattern) ? options.modelPattern[0] : options?.modelPattern;
			const parsed = selector ? parseModelPattern(selector, models) : undefined;
			return {
				model: options?.model ?? parsed?.model,
				thinkingLevel: options?.thinkingLevel ?? parsed?.thinkingLevel ?? Effort.High,
			};
		});
		const cwd = makeTempDir();
		const sessionFile = await createPersistedSession(
			cwd,
			perCall(identity, level, { resolvedModel: "mock/coding-router:low" }),
		);
		const manager = await SessionManager.open(sessionFile);
		manager.appendModelChange("mock/switched", "temporary");
		await manager.close();
		const ref = createRef(sessionFile);
		const reviver = await reviverFor(cwd, ref, {
			settings: Settings.isolated({ modelRoles: { review: identity } }),
			modelRegistry: stubRegistry(models),
		});

		const revived = await reviver(ref);
		expect(`${revived.model?.provider}/${revived.model?.id}`).toBe(identity);
		expect(revived.thinkingLevel).toBe(level);
	});

	it("waits for pending background discovery before looking up a per-call worker's model", async () => {
		const model = mockModel("discovered-model");
		const refresh = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		let warm = false;
		const awaitBackgroundRefresh = vi.fn(async () => {
			started.resolve();
			await refresh.promise;
			warm = true;
		});
		const created = stubCreate(options => ({ model: options?.model }));
		const pending = revivePersisted(
			perCall("mock/discovered-model", Effort.Low, { resolvedModel: "mock/discovered-model:low" }),
			{
				settings: Settings.isolated({ modelRoles: { review: "mock/discovered-model" } }),
				modelRegistry: {
					authStorage: {},
					awaitBackgroundRefresh,
					getDiscoverableProviders: () => [],
					getAvailable: () => (warm ? [model] : []),
					getAll: () => (warm ? [model] : []),
				} as unknown as ModelRegistry,
			},
		);
		const settled = pending.then(
			() => "settled",
			() => "settled",
		);
		expect(await Promise.race([started.promise.then(() => "waiting"), settled])).toBe("waiting");
		expect(created.spy).not.toHaveBeenCalled();
		refresh.resolve();
		expect((await pending).model).toBe(model);
		expect(awaitBackgroundRefresh).toHaveBeenCalledTimes(1);
	});

	/** Session agents a parent gains by mentioning `^mock/mentioned`. */
	function mentionAgents(cwd: string, models: Model[], modelRegistry: ModelRegistry): AgentDefinition[] {
		const mentions = new ModelMentionRegistry({
			sessionManager: SessionManager.inMemory(cwd),
			modelRegistry,
			scopedModels: () => models,
		});
		mentions.syncFromBranch();
		mentions.register("mock/mentioned");
		return mentions.sessionAgents();
	}

	const liveParent = (model: Model, cwd: string, agents: AgentDefinition[] = [], roots = MERGE_ROOTS) => ({
		model,
		sessionManager: { getCwd: () => cwd },
		effectiveExtensionRoots: roots,
		getSessionAgents: () => agents,
	});

	const mentionedWorker = perCall("mock/mentioned", Effort.Low, { agent: "m1" });

	/** A fake whose dispose releases the revived writer, as lifecycle disposal expects. */
	const stubClosingCreate = () =>
		stubCreate(options => ({ model: options?.model, dispose: async () => options?.sessionManager?.close() }));

	/** A lifecycle over the global registry, disposed after the test. */
	function lifecycleWith(factory: PersistedSubagentReviverFactory) {
		const lifecycle = new AgentLifecycleManager(AgentRegistry.global());
		lifecycle.setPersistedSubagentReviverFactory(factory, () => 0);
		cleanups.unshift(() => lifecycle.dispose());
		return lifecycle;
	}

	it("revives a killed per-call worker with its live parent's local mention and discovery scope", async () => {
		const cwd = makeTempDir();
		const parentCwd = makeTempDir();
		const [target, parentModel, rootMentionModel] = ["mentioned", "parent", "root-mention"].map(id => mockModel(id));
		const models = [target, parentModel, rootMentionModel];
		const modelRegistry = stubRegistry(models);
		const parentAgents = mentionAgents(parentCwd, models, modelRegistry);
		const parentRoots: EffectiveExtensionRoots = { ...MERGE_ROOTS, explicit: [parentCwd], mode: "explicit-only" };
		const discover = discoverAgents();
		const created = stubClosingCreate();
		const sessionFile = await createPersistedSession(cwd, mentionedWorker);
		registerAgent("parent", { session: liveParent(parentModel, parentCwd, parentAgents, parentRoots) });
		registerAgent("child", { ...createRef(sessionFile), parentId: "parent", status: "aborted" });
		const rootAgents = [{ ...parentAgents[0]!, model: ["mock/root-mention"] }];
		const lifecycle = lifecycleWith(createFactory(cwd, { modelRegistry, sessionAgents: rootAgents }));

		expect((await lifecycle.ensureLive("child")).model).toBe(target);
		expect(discover).toHaveBeenCalledWith(parentCwd, undefined, parentRoots);
		expect(dispatchCheck(created)(target)).toBeUndefined();
		expect(() => dispatchCheck(created)(rootMentionModel)).toThrow(/not approved/);
	});

	it.each(["parked", "missing"] as const)(
		"refuses a nested %s parent's local grant at revival rather than borrowing a root mention",
		async parentStatus => {
			const cwd = makeTempDir();
			const target = mockModel("mentioned");
			const parentModel = mockModel("parent");
			const modelRegistry = stubRegistry([target, parentModel]);
			const agents = mentionAgents(cwd, [target, parentModel], modelRegistry);
			discoverAgents();
			const created = stubClosingCreate();
			const sessionFile = await createPersistedSession(cwd, mentionedWorker);
			if (parentStatus === "parked") {
				registerAgent("parent", { status: "parked", sessionFile: path.join(cwd, "parent.jsonl") });
			}
			registerAgent("child", { ...createRef(sessionFile), parentId: "parent" });
			const factory = createFactory(cwd, { modelRegistry, sessionAgents: agents });
			const probes: string[] = [];
			const lifecycle = lifecycleWith(ref => {
				probes.push(ref.id);
				return factory(ref);
			});

			await expect(lifecycle.ensureLive("child")).rejects.toThrow(
				"parent-local agent grants are unavailable until the parent is revived",
			);
			expect(created.spy).not.toHaveBeenCalled();
			expect(probes).toEqual(["child"]);
			expect(AgentRegistry.global().get("parent")?.status).toBe(parentStatus === "parked" ? "parked" : undefined);
			// The failed approval releases the writer and cold adoption, so an explicit
			// parent revival can restore its own authorization before retrying the child.
			await (await SessionManager.open(sessionFile)).close();
			registerAgent("parent", { session: liveParent(parentModel, cwd, agents) });
			await lifecycle.ensureLive("child");
			expect(dispatchCheck(created)(target)).toBeUndefined();
		},
	);

	// Bundled and user frontmatter share one trust branch; bundled stands for both. Mention agents
	// of the root session grant its direct children.
	it.each(["bundled", "role", "root mention"] as const)(
		"keeps current %s grants for a per-call worker without a live parent",
		async grant => {
			const target = mockModel(grant === "root mention" ? "mentioned" : "independent");
			const modelRegistry = stubRegistry([target]);
			const selected: AgentDefinition = {
				name: "selected",
				description: "selected",
				systemPrompt: "work",
				source: "bundled",
				model: grant === "bundled" ? ["mock/independent"] : undefined,
			};
			discoverAgents(grant === "root mention" ? [] : [selected]);
			const created = stubCreate(() => ({ model: target }));
			cleanups.unshift(() => created.options?.sessionManager?.close());
			const cwd = makeTempDir();
			const init =
				grant === "root mention" ? mentionedWorker : perCall("mock/independent", Effort.Low, { agent: "selected" });
			const ref = createRef(await createPersistedSession(cwd, init));
			const reviver = await reviverFor(
				cwd,
				grant === "root mention" ? ref : { ...ref, parentId: "unavailable-parent" },
				{
					settings: Settings.isolated(grant === "role" ? { modelRoles: { review: "mock/independent" } } : {}),
					modelRegistry,
					sessionAgents: grant === "root mention" ? mentionAgents(cwd, [target], modelRegistry) : [],
				},
			);

			expect((await reviver(ref)).model).toBe(target);
			expect(dispatchCheck(created)(target)).toBeUndefined();
		},
	);

	it("grants a revived per-call worker its real live parent's model, never the root session's", async () => {
		discoverAgents();
		const parentModel = mockModel("parent-model");
		const rootModel = mockModel("root-model");
		const created = stubCreate(options => ({ model: options?.model }));
		const childOf = async (parentId: string, model = parentModel) => {
			const cwd = makeTempDir();
			const identity = `mock/${model.id}`;
			const init = perCall(identity, Effort.Low, { agent: "task", resolvedModel: identity });
			const ref = { ...createRef(await createPersistedSession(cwd, init)), parentId };
			const owner = { model: rootModel, modelRegistry: stubRegistry([parentModel, rootModel]) };
			await (
				await reviverFor(cwd, ref, owner)
			)(ref);
			return dispatchCheck(created);
		};

		registerAgent("parent", { session: liveParent(parentModel, "/tmp"), status: "running" });
		const nested = await childOf("parent");
		expect(nested(parentModel)).toBeUndefined();
		expect(() => nested(rootModel)).toThrow(/not approved/);

		// A parked parent grants nothing; the root's model is not substituted.
		AgentRegistry.global().unregister("parent");
		expect(() => nested(parentModel)).toThrow(`Parent agent "parent"`);
		// An unavailable model is not an approval denial, so the parked parent is not blamed for it.
		const missing = mockModel("missing-model");
		expect(() => nested(missing)).toThrow(PerCallModelUnavailableError);
		expect(() => nested(missing)).not.toThrow(`Parent agent "parent"`);
		await expect(childOf("parent")).rejects.toThrow(`Parent agent "parent"`);
		await expect(childOf("parent", rootModel)).rejects.toThrow(/not approved/);

		// The root session is the real parent of its direct children.
		const direct = await childOf("Main", rootModel);
		expect(direct(rootModel)).toBeUndefined();
		expect(() => direct(parentModel)).toThrow(/not approved/);
	});

	it("restores the persisted per-agent advisor opt-in on cold revival", async () => {
		const created = stubCreate();
		const advisorSettings = async (advisor?: string) => {
			await revivePersisted({ advisor });
			return revivedSettings(created);
		};

		const advised = await advisorSettings("moonshot/k3");
		expect(cfgAdvisorEnabled.get(advised)).toBe(true);
		expect(advised.getModelRole("advisor")).toBe("moonshot/k3");
		const roleAdvised = await advisorSettings("on");
		expect(cfgAdvisorEnabled.get(roleAdvised)).toBe(true);
		expect(roleAdvised.getModelRole("advisor")).toBeUndefined();
		expect(cfgAdvisorEnabled.get(await advisorSettings())).toBe(false);

		// A nested spawn persists its owner-resolved advisor; root settings with another advisor don't override it.
		await revivePersisted(
			{ advisor: "anthropic/claude-sonnet-4-5:high" },
			{ settings: Settings.isolated({ modelRoles: { advisor: "anthropic/claude-haiku-4-5" } }) },
		);
		expect(revivedSettings(created).getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
	});

	// If this regresses, a cold-revived child whose agent's `skills` allowlist narrowed its list gets every discovered
	// skill back in its `skill://` registry and passes them all to the subagents it spawns.
	it("restores the skill list a spawn's skills allowlist narrowed, keeping its unlisted skills hidden", async () => {
		const created = stubCreate();
		const cwd = makeTempDir();
		for (const name of ["revive-alpha", "revive-beta", "revive-gamma"]) {
			await Bun.write(
				path.join(cwd, ".omp", "skills", name, "SKILL.md"),
				`---\nname: ${name}\ndescription: ${name} skill\n---\n${name} body\n`,
			);
		}
		const ref = createRef(
			await createPersistedSession(cwd, { skills: ["revive-alpha", "revive-beta"], hiddenSkills: ["revive-beta"] }),
		);
		await (
			await reviverFor(cwd, ref)
		)(ref);
		expect(created.options?.skills?.map(skill => ({ name: skill.name, hidden: skill.hide === true }))).toEqual([
			{ name: "revive-alpha", hidden: false },
			{ name: "revive-beta", hidden: true },
		]);

		await revivePersisted({ skills: [] });
		expect(created.options?.skills).toEqual([]);
		// A contract without the field leaves skill discovery to the revived session, as before.
		await revivePersisted();
		expect(created.options?.skills).toBeUndefined();
	});

	// If this regresses, a narrowed child whose skills come from the owner's explicit or configured extension packages
	// revives without them: the restoring discovery runs outside createAgentSession's extension-root scope.
	it("restores narrowed skills from the live owner's extension roots", async () => {
		const created = stubCreate();
		const cwd = makeTempDir();
		const extension = path.join(cwd, "owner-extension");
		await Bun.write(
			path.join(extension, "skills", "revive-extension", "SKILL.md"),
			"---\nname: revive-extension\ndescription: revive-extension skill\n---\nrevive-extension body\n",
		);
		const ref = createRef(await createPersistedSession(cwd, { skills: ["revive-extension"] }));
		await (
			await reviverFor(cwd, ref, { extensionRoots: () => ({ ...MERGE_ROOTS, explicit: [extension] }) })
		)(ref);
		expect(created.options?.skills?.map(skill => skill.name)).toEqual(["revive-extension"]);
	});

	it.each([
		// A custom role re-resolves with the persisted model as fallback; the default role pins it.
		{ modelRole: "review-fast", pattern: ["@review-fast", "anthropic/claude-sonnet-4-5"] },
		{ modelRole: "default", pattern: "anthropic/claude-sonnet-4-5" },
	] as Array<{ modelRole: string; pattern: string | string[] }>)(
		"restores the persisted $modelRole model role before reopening the session",
		async ({ modelRole, pattern }) => {
			const created = stubCreate();
			await revivePersisted({ restrictToolNames: false, modelRole });
			expect(created.options?.modelPattern).toEqual(pattern);
			expect(created.options?.modelPatternParentFallback).toBe("anthropic/claude-sonnet-4-5");
		},
	);

	it("restores compaction threshold behavior after parent settings change", async () => {
		const parentSettings = Settings.isolated({
			"compaction.thresholdPercent": 45,
			"compaction.thresholdTokens": 120_000,
		});
		const created = stubCreate();
		const compactionThreshold = { thresholdPercent: 72, thresholdTokens: -1 };
		await revivePersisted({ compactionThreshold }, { settings: parentSettings });

		const revivedCompaction = cfgCompaction.get(revivedSettings(created));
		expect(shouldCompact(130_000, 200_000, cfgCompaction.get(parentSettings))).toBe(true);
		expect(resolveThresholdTokens(200_000, revivedCompaction)).toBe(144_000);
		expect(shouldCompact(130_000, 200_000, revivedCompaction)).toBe(false);
		expect(shouldCompact(144_001, 200_000, revivedCompaction)).toBe(true);
	});

	it("follows its agent's current Spotlight entry, as a resumed session follows the experiment switch", async () => {
		const settings = Settings.isolated({
			"spotlight.experiment.enabled": true,
			"task.agentSpotlightOverrides": { reviewer: false },
		});
		const created = stubCreate();
		await revivePersisted({ agent: "reviewer" }, { settings });
		expect(spotlightAllowed(revivedSettings(created))).toBe(false);
		await revivePersisted({ agent: "worker" }, { settings });
		expect(spotlightAllowed(revivedSettings(created))).toBe(true);
	});

	it("caps a revived subagent's cache warming at streaming, like a fresh spawn, so it never warms once settled", async () => {
		const created = stubCreate();
		await revivePersisted({}, { settings: Settings.isolated({ "providers.cacheWarming": "idle" }) });
		expect(created.options?.cacheWarming).toBe("streaming");
	});

	it("reinstalls the spawn's subagent fallback chain so it still routes at a changed effort (#13789)", async () => {
		const created = stubCreate();
		const retryFallback = { primary: "xai-oauth/grok-4.7:high", chain: ["openai/gpt-4o-mini"] };
		await revivePersisted({ restrictToolNames: false, modelRole: "task", retryFallback });

		const settings = revivedSettings(created);
		const grok = getBundledModel("xai-oauth", "grok-4.7");
		const context: RetryFallbackResolutionContext = {
			chains: getRetryFallbackChains(settings),
			getModelRole: role => settings.getModelRole(role),
			modelLookup: {
				find: (provider, id) => (provider === grok.provider && id === grok.id ? grok : undefined),
				hasProvider: provider => provider === grok.provider,
			},
		};
		const live = "xai-oauth/grok-4.7:xhigh";
		const chainKey = resolveRetryFallbackChainKey(context, live, grok);
		expect(chainKey).toBe("subagent:persisted-restricted");
		const candidates = findRetryFallbackCandidates(context, chainKey!, live, grok);
		expect(candidates.map(candidate => candidate.raw)).toEqual(["openai/gpt-4o-mini"]);
	});

	it("keeps a named model held to its own chain after cold revival", async () => {
		const cwd = makeTempDir("@pi-revive-named-model-");
		const named = "anthropic/claude-opus-4";
		const sessionFile = await createPersistedSession(cwd, {
			resolvedModel: named,
			retryFallback: { primary: named, chain: [], exclusive: true },
		});
		const parentSettings = Settings.isolated({ "retry.fallbackChains": { [named]: ["google/gemini-2.5-pro"] } });
		const created = stubCreate();

		const ref = createRef(sessionFile);
		await (
			await reviverFor(cwd, ref, { settings: parentSettings })
		)(ref);

		const settings = revivedSettings(created);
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
				settings,
				modelRegistry: {
					find: (provider: string, id: string) =>
						provider === opus.provider && id === opus.id ? opus : undefined,
					hasProvider: () => true,
				},
				configWarnings: [],
			} as unknown as TurnRecoveryHost,
			{
				exclusiveRetryFallbackRole: created.options?.exclusiveRetryFallbackRole,
				deferFallbackChainValidation: true,
			},
		);
		const candidates = recovery
			.retryFallbackChainKeys(named)
			.flatMap(role => recovery.findRetryFallbackCandidates(role, named).map(candidate => candidate.raw));
		expect(candidates).toEqual([]);
	});

	it("installs an IRC wake monitor that emits cold-revive lifecycle frames on the shared bus", async () => {
		const eventBus = new EventBus();
		const frames: RpcSubagentFrame[] = [];
		const terminal = Promise.withResolvers<void>();
		const rpcRegistry = new RpcSubagentRegistry(eventBus, frame => {
			frames.push(frame);
			if (frame.type === "subagent_lifecycle" && frame.payload.status !== "started") terminal.resolve();
		});
		cleanups.push(() => rpcRegistry.dispose());
		rpcRegistry.setSubscriptionLevel("progress");
		const { ref, handle } = await reviveRegistered(eventBus);
		await runWake(handle);
		await terminal.promise;

		expect(frames[0]).toMatchObject({ type: "subagent_lifecycle", payload: { id: ref.id, status: "started" } });
		const last = frames.at(-1);
		if (last?.type !== "subagent_lifecycle") throw new Error("expected terminal lifecycle frame");
		expect(last.payload.id).toBe(ref.id);
		expect(last.payload.status).not.toBe("started");
	});

	describe("wake-turn relay", () => {
		const providerError: LastAssistantStop = {
			stopReason: "error",
			errorMessage: "402 usage balance exhausted",
			provider: "some-provider",
			model: "some-model",
		};
		const boom = Object.assign(new Error("boom while waking"), {
			stack: "boom while waking\n    at deepInternal (secret.ts:99:1)",
		});

		// A read-only scout has no `hub` tool: without the relay its answer is stranded in its transcript.
		// A failed, cancelled or empty wake turn must not look like a healthy peer that chose not to
		// answer; a thrown error's stack belongs in logs, not in the waking peer's model context.
		it.each([
			{
				name: "the turn's final text",
				stop: "# Full table\n\n| tool | file |\n|---|---|\n| read | read.ts |",
				contains: ["# full table\n\n| tool | file |\n|---|---|\n| read | read.ts |"],
			},
			{
				name: "the attributed provider error",
				stop: providerError,
				contains: ["[some-provider/some-model]", "402 usage balance exhausted", "history://"],
			},
			{ name: "a cancellation notice", stop: { stopReason: "aborted" }, contains: ["cancel", "history://"] },
			{ name: "a no-output notice", contains: ["no output", "history://"] },
			{
				name: "the thrown error without its stack",
				error: boom,
				contains: ["boom while waking"],
				excludes: ["secret.ts:99", "at deepinternal"],
			},
		] as Array<{
			name: string;
			stop?: string | LastAssistantStop;
			error?: Error;
			contains: string[];
			excludes?: string[];
		}>)("relays $name", async ({ stop, error, contains, excludes = [] }) => {
			const { ref, handle } = await reviveRegistered();
			const reply = IrcBus.global().wait("Main", { from: ref.id }, 5000);
			await runWake(
				handle,
				() => {
					expect(handle.trackedReplies).toHaveLength(1);
					if (stop) handle.setLastAssistant(stop);
				},
				{ error },
			);

			const msg = await reply;
			expect(msg?.replyTo).toBe("irc-42");
			const body = msg?.body.toLowerCase() ?? "";
			for (const part of contains) expect(body).toContain(part.replace("history://", `history://${ref.id}`));
			for (const part of excludes) expect(body).not.toContain(part);
		});

		it("stays silent when the agent already answered its waker during the turn", async () => {
			const { ref, handle } = await reviveRegistered();
			const bus = IrcBus.global();
			let duplicate: Promise<IrcMessage | null> | undefined;
			await runWake(handle, async () => {
				const answered = bus.wait("Main", { from: ref.id }, 5000);
				await bus.send({ from: ref.id, to: "Main", body: "here you go" });
				expect((await answered)?.body).toBe("here you go");
				handle.setLastAssistant("Sent the table via hub.");
				duplicate = bus.wait("Main", { from: ref.id }, 200);
			});
			expect(await duplicate).toBeNull();
		});

		it("never relays a wake turn woken by another relay", async () => {
			// Relay messages are answers, not wake sources; otherwise two idle subagents ping-pong forever.
			const { handle } = await reviveRegistered();
			const delivered: IrcMessage[] = [];
			registerAgent("Peer", { session: capturingPeer(delivered) });
			const record: CustomMessage = {
				...wakeRecord("Peer"),
				details: { id: "irc-43", from: "Peer", message: "You hang up", wakeRelay: true },
			};
			await runWake(handle, () => handle.setLastAssistant("No YOU hang up"), { record });
			expect(delivered).toHaveLength(0);
		});

		it("reports the failure even after the agent sent a progress ping to the waker", async () => {
			// A progress ping is not an answer, so a failed wake turn must still tell the waker it died.
			const { ref, handle } = await reviveRegistered();
			const delivered: IrcMessage[] = [];
			registerAgent("Main", { kind: "main", parentId: undefined, session: capturingPeer(delivered) });
			await runWake(handle, async () => {
				await IrcBus.global().send({ from: ref.id, to: "Main", body: "on it" });
				handle.setLastAssistant(providerError);
			});

			expect(delivered.map(msg => msg.body)[0]).toBe("on it");
			expect(delivered).toHaveLength(2);
			expect(delivered[1]?.wakeRelay).toBe(true);
			expect(delivered[1]?.body).toContain("402 usage balance exhausted");
			expect(delivered[1]?.body.toLowerCase()).toContain("earlier in this turn");
		});
	});
});

describe("cold revival replays the system prompt the last request sent", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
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

	type PromptBuilder = (toolNames: string[], options?: CreateAgentSessionOptions) => string[];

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
				model: mockModel("mock"),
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

	/** Next `createAgentSession` call builds a recording session; `onCreate` sees it first. */
	function nextRecordingSession(
		buildPrompt: PromptBuilder,
		responses: MockResponseSource,
		hooks?: ExtensionHooks,
		toolNames?: string[],
		onCreate?: (recording: RecordingSession, options: CreateAgentSessionOptions) => void,
	): { current?: RecordingSession } {
		const holder: { current?: RecordingSession } = {};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementationOnce(async options => {
			const recording = createRecordingSession(
				options!.sessionManager!,
				names => buildPrompt(names, options),
				responses,
				hooks,
				toolNames,
			);
			holder.current = recording;
			onCreate?.(recording, options!);
			return { session: recording.session } as CreateAgentSessionResult;
		});
		return holder;
	}

	function runChild(
		cwd: string,
		extra: { sessionFile?: string; artifactsDir: string; keepAlive?: boolean; charter?: string },
	) {
		const { charter = "charter", ...rest } = extra;
		return executorModule.runSubprocess({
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
			...rest,
		});
	}

	async function promptIdle(session: AgentSession, text: string): Promise<void> {
		await session.prompt(text);
		await session.waitForIdle();
	}

	/** Spawns through runSubprocess on a real session, then returns its live session and requests. */
	async function spawn(
		cwd: string,
		buildPrompt: PromptBuilder,
		responses: MockResponseSource = spawnResponses(),
		hooks?: ExtensionHooks,
		toolNames?: string[],
		keepAlive?: boolean,
		charter?: string,
	): Promise<RecordingSession> {
		const spawned = nextRecordingSession(buildPrompt, responses, hooks, toolNames, (recording, options) => {
			// The SDK registers a spawned child, which keeps it live after it yields.
			registerAgent("prompt-blocks", {
				parentId: undefined,
				session: recording.session,
				sessionFile: options.sessionManager!.getSessionFile() ?? null,
				status: "running",
			});
		});
		const result = await runChild(cwd, { artifactsDir: cwd, keepAlive, charter });
		expect(result.exitCode, result.error).toBe(0);
		if (!spawned.current) throw new Error("Expected the spawn to create a session");
		return spawned.current;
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
		// The SDK hands every rebuild's fresh default prompt to the revival's builder, so replay is visible.
		nextRecordingSession(subagentPrompt, [{ content: ["follow-up"] }], hooks, undefined, (recording, options) => {
			revive.recording = recording;
			revive.cwd = options.cwd;
		});
		return revive;
	}

	/** Cold-revives the parked transcript the way the Agent Hub does and returns the follow-up's request. */
	async function reviveAndFollowUp(cwd: string, hooks?: ExtensionHooks): Promise<{ system: string[]; tools: string }> {
		const revive = stubColdRevive(hooks);
		const ref = { ...createRef(path.join(cwd, "prompt-blocks.jsonl")), id: "prompt-blocks" };
		await promptIdle(localSession(await (await reviverFor(cwd, ref))(ref)), "follow-up");
		const revived = revive.recording;
		if (!revived) throw new Error("Expected the revive to create a session");
		return { system: revived.requests[0]!, tools: revived.toolRequests[0]! };
	}

	/** Parks the spawned subagent, runs `whileParked`, and warm-revives it through the lifecycle. */
	async function parkAndRevive(
		buildPrompt: PromptBuilder,
		{
			hooks,
			toolNames,
			whileParked,
		}: { hooks?: ExtensionHooks; toolNames?: string[]; whileParked?: () => void } = {},
	): Promise<{ live: AgentSession; warm: RecordingSession }> {
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park("prompt-blocks");
		whileParked?.();
		const warm = nextRecordingSession(buildPrompt, [{ content: ["next"] }], hooks, toolNames);
		const live = localSession(await lifecycle.ensureLive("prompt-blocks"));
		if (!warm.current || live !== warm.current.session)
			throw new Error("Expected a warm revive through the lifecycle");
		return { live, warm: warm.current };
	}

	let batch = 1;
	const batchPrompt = (toolNames: string[]) => ["base", `batch ${batch}`, `tools: ${toolNames.join(",")}`];
	beforeEach(() => {
		batch = 1;
	});

	/** The executor's own subagent prompt over a default block listing the active tools. */
	function subagentPrompt(toolNames: string[], options?: CreateAgentSessionOptions): string[] {
		const build = options?.systemPrompt;
		if (typeof build !== "function") throw new Error("Expected a system prompt builder");
		const resolved = build([`default: ${toolNames.join(",")}`]);
		return typeof resolved === "string"
			? [resolved]
			: Array.isArray(resolved)
				? resolved
				: [...resolved.systemPrompt];
	}

	const registerPeer = (activity?: string) =>
		registerAgent("Peer", { parentId: undefined, status: "running", activity });

	it("replays the blocks after a first-turn before_agent_start tool change", async () => {
		const cwd = makeTempDir();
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

	it("replays the blocks after a warm revive rebuilds the base and runs a request, without the finished batch's items", async () => {
		const cwd = makeTempDir();
		await spawn(cwd, batchPrompt);
		const { live, warm } = await parkAndRevive(batchPrompt);
		batch = 2;
		await live.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await promptIdle(live, "next batch");
		expect(warm.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		expect(warm.toolRequests.at(-1)).toContain("yield tool item#0");
		// The pool clears the contract when the batch finishes, without a model call.
		await live.setWorkPoolYieldItems([]);
		await AgentLifecycleManager.global().park("prompt-blocks");

		const revived = await reviveAndFollowUp(cwd);
		expect(revived.system).toEqual(warm.requests.at(-1)!);
		expect(revived.tools).not.toContain("item#0");
	});

	it("warm-revives with the tools its spawn enabled, without the parent-owned todo", async () => {
		const cwd = makeTempDir();
		const buildPrompt = (toolNames: string[]) => ["base", `tools: ${toolNames.join(",")}`];
		const spawned = await spawn(cwd, buildPrompt, spawnResponses(), {}, ["read", "todo"]);
		const spawnedTools = spawned.session.getEnabledToolNames();
		expect(spawnedTools).not.toContain("todo");
		const { live, warm } = await parkAndRevive(buildPrompt, { toolNames: ["read", "todo"] });
		expect(live.getEnabledToolNames()).toEqual(spawnedTools);
		await promptIdle(live, "next");
		expect(warm.requests.at(-1)).toEqual(spawned.requests.at(-1)!);
		expect(warm.toolRequests.at(-1)).toBe(spawned.toolRequests.at(-1)!);
	});

	it("warm-revives with the roster it was sent with, not a discarded rebuild's or a joined peer's", async () => {
		const spawned = await spawn(makeTempDir(), subagentPrompt);
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no live agents)");
		expect(spawned.requests.at(-1)!.join("\n")).not.toContain("parked peer(s) omitted");
		registerPeer();
		await spawned.session.proposeHeadRefresh(() => false);
		expect(spawned.session.systemPrompt.join("\n")).not.toContain("`Peer`");
		const { live, warm } = await parkAndRevive(subagentPrompt);
		await promptIdle(live, "next");
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
		// A rebuild after the revive keeps the roster too: a live one would rewrite the cached conversation.
		const revivedPrompt = [...live.systemPrompt];
		await live.proposeHeadRefresh();
		expect(live.systemPrompt).toEqual(revivedPrompt);
	});

	// Peer rows carry live activity, so a rebuild that collected the roster again would change the
	// prompt's bytes and lose the provider's prompt cache. A rebuild whose default blocks change loses
	// the cached prefix anyway, so the roster catches up there.
	it("keeps a live subagent's roster across a rebuild until the rest of its prompt changes", async () => {
		registerPeer("reading a.ts");
		const spawned = await spawn(makeTempDir(), subagentPrompt);
		const sentPrompt = spawned.requests.at(-1)!;
		expect(sentPrompt.join("\n")).toContain("`Peer` — Peer (sub, running): reading a.ts");

		AgentRegistry.global().setActivity("Peer", "editing b.ts");
		await spawned.session.proposeHeadRefresh();
		await promptIdle(spawned.session, "next");
		expect(spawned.requests.at(-1)).toEqual(sentPrompt);

		await spawned.session.setActiveToolsByName(["read"]);
		expect(spawned.session.systemPrompt.join("\n")).toContain("`Peer` — Peer (sub, running): editing b.ts");
	});

	it("warm-revives with the roster its base held when a before_agent_start hook rewrites the prompt", async () => {
		const hooks = {
			beforeAgentStart: async (_session: AgentSession, systemPrompt: string[]) => [
				`${systemPrompt.join("\n\n")}\n\nhooked`,
			],
		};
		const spawned = await spawn(makeTempDir(), subagentPrompt, spawnResponses(), hooks);
		expect(spawned.requests.at(-1)).toHaveLength(1);
		registerPeer();
		const { live, warm } = await parkAndRevive(subagentPrompt, { hooks });
		await promptIdle(live, "next");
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
		const spawned = await spawn(makeTempDir("@pi-revive-roster-records-"), subagentPrompt);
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
		const { live } = await parkAndRevive(subagentPrompt);
		await promptIdle(live, "next");
		expect(rosterRecords(live.sessionManager)).toBe(2);
	});

	// If this regresses, every one-shot subagent's transcript carries a copy of each peer roster its prompt showed,
	// which no revive ever reads.
	it("records no roster in the transcript of a one-shot subagent", async () => {
		const cwd = makeTempDir("@pi-one-shot-roster-");
		const spawned = await spawn(cwd, subagentPrompt, spawnResponses(), undefined, undefined, false);
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no live agents)");
		expect(spawned.requests.at(-1)!.join("\n")).not.toContain("parked peer(s) omitted");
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
		const spawned = await spawn(cwd, subagentPrompt);
		expect(spawned.requests.at(-1)!.join("\n")).toContain("(no live agents)");
		expect(spawned.requests.at(-1)!.join("\n")).not.toContain("parked peer(s) omitted");
		await AgentLifecycleManager.global().park("prompt-blocks");
		// Rename the records rather than drop them, so the transcript's entry tree stays whole.
		const sessionFile = path.join(cwd, "prompt-blocks.jsonl");
		const recorded = await Bun.file(sessionFile).text();
		const unrecorded = recorded.replaceAll('"customType":"subagent-irc-roster"', '"customType":"older-version"');
		expect(unrecorded).not.toBe(recorded);
		await Bun.write(sessionFile, unrecorded);

		const { live, warm } = await parkAndRevive(subagentPrompt, { whileParked: () => registerPeer() });
		await promptIdle(live, "next");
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
		await promptIdle(live, "follow-up");
		// A cold revive replays the system prompt the parked session's last request sent.
		expect(cold.requests[0]).toEqual(spawned.requests.at(-1)!);
	}

	// If this regresses, a parked subagent keeps the inputs of its finished run in memory for as long as it stays
	// parked, or comes back from its transcript with a prompt other than the one it was sent with, and the provider
	// writes the whole conversation to its prompt cache again; or its transcript gains another copy of its spawn
	// inputs every time it parks.
	it("parks with its spawn spec in its transcript and warm-revives from it to the request it sent", async () => {
		const cwd = makeTempDir("@pi-revive-recorded-inputs-");
		const spawned = await spawn(cwd, subagentPrompt);
		await AgentLifecycleManager.global().park("prompt-blocks");
		expect(await reviveRecords(cwd)).toHaveLength(1);

		const { live, warm } = await parkAndRevive(subagentPrompt);
		await promptIdle(live, "next");
		expect(warm.requests[0]).toEqual(spawned.requests.at(-1)!);
		expect(warm.toolRequests[0]).toBe(spawned.toolRequests.at(-1)!);
		// The spawn wrote the spec; a park writes none of its own, and the next revive reads the same one.
		await AgentLifecycleManager.global().park("prompt-blocks");
		expect(live.isDisposed).toBe(true);
		expect(await reviveRecords(cwd)).toHaveLength(1);
		const { live: liveAgain, warm: again } = await parkAndRevive(subagentPrompt);
		await promptIdle(liveAgain, "next");
		expect(again.requests[0]).toEqual(spawned.requests.at(-1)!);
		expect(again.toolRequests[0]).toBe(spawned.toolRequests.at(-1)!);
	});

	// If this regresses, a parked subagent whose run changed its settings comes back under the settings of its spawn,
	// or that run's writes are written to its transcript, where the spawn spec deliberately keeps a credential out.
	it("revives under the settings its run wrote, which its transcript never holds", async () => {
		const cwd = makeTempDir("@pi-revive-changed-inputs-");
		await spawn(cwd, subagentPrompt);
		await AgentLifecycleManager.global().park("prompt-blocks");
		const { live } = await parkAndRevive(subagentPrompt);
		await promptIdle(live, "next");
		const written = !cfgContextPromotionEnabled.get(live);
		cfgContextPromotionEnabled.set(live, written);
		await AgentLifecycleManager.global().park("prompt-blocks");
		// The run's own writes live in the parked subagent's cache, not in the transcript: the spawn's spec is all it holds.
		expect(await reviveRecords(cwd)).toHaveLength(1);

		let revivedSettings: Settings | undefined;
		nextRecordingSession(subagentPrompt, [{ content: ["next"] }], undefined, undefined, (_recording, options) => {
			revivedSettings = options.settings;
		});
		await AgentLifecycleManager.global().ensureLive("prompt-blocks");
		if (!revivedSettings) throw new Error("Expected a warm revive through the lifecycle");
		expect(cfgContextPromotionEnabled.get(revivedSettings)).toBe(written);
	});

	// If this regresses, a parked subagent whose transcript holds no spawn spec (written before spawn specs, or by a
	// seance consult) can no longer be messaged: its revive fails instead of going cold.
	it("revives cold when its transcript holds no spawn spec", async () => {
		const cwd = makeTempDir("@pi-revive-unrecorded-inputs-");
		const spawned = await spawn(cwd, subagentPrompt);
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
		const spawned = await spawn(cwd, subagentPrompt);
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
		const spawned = await spawn(cwd, subagentPrompt);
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
			const spawned = await spawn(cwd, subagentPrompt);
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
		const spawned = await spawn(cwd, subagentPrompt);
		const lifecycle = AgentLifecycleManager.global();
		const coldRevivers = countColdRevivers(lifecycle, cwd);
		const { live } = await parkAndRevive(subagentPrompt);
		await promptIdle(live, "next");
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
		const spawned = await spawn(cwd, subagentPrompt);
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
		const cwd = makeTempDir();
		const appendPolicy = async (_session: AgentSession, systemPrompt: string[]) => [...systemPrompt, "policy"];
		let rebuildInWindow = false;
		const spawned = await spawn(cwd, batchPrompt, [...spawnResponses(), { content: ["next"] }], {
			beforeAgentStart: appendPolicy,
			// A rebuild between the hook and the request leaves the turn's override on the wire.
			beforeModelCall: async session => {
				if (!rebuildInWindow) return;
				rebuildInWindow = false;
				batch = 2;
				await session.proposeHeadRefresh();
			},
		});
		rebuildInWindow = true;
		await promptIdle(spawned.session, "next");
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 1", "tools: read,yield", "policy"]);
		await spawned.session.dispose();

		const revived = await reviveAndFollowUp(cwd, { beforeAgentStart: appendPolicy });
		expect(revived.system).toEqual(spawned.requests.at(-1)!);
	});

	it("re-reads the contract after a same-path reload restores an older one", async () => {
		const cwd = makeTempDir();
		const spawned = await spawn(cwd, batchPrompt, [
			...spawnResponses(),
			{ content: ["next"] },
			{ content: ["again"] },
		]);
		const sessionFile = path.join(cwd, "prompt-blocks.jsonl");
		await spawned.session.sessionManager.flush();
		const beforeBatch = await Bun.file(sessionFile).text();
		batch = 2;
		await spawned.session.setWorkPoolYieldItems([{ id: "item", index: 0 }]);
		await promptIdle(spawned.session, "next batch");
		// An older transcript, whose latest contract is the batch-1 one, is restored and reloaded.
		await spawned.session.sessionManager.flush();
		await Bun.write(sessionFile, beforeBatch);
		await spawned.session.reload();
		await promptIdle(spawned.session, "again");
		expect(spawned.requests.at(-1)).toEqual(["base", "batch 2", "tools: read,yield"]);
		await spawned.session.dispose();

		const revived = await reviveAndFollowUp(cwd);
		expect(revived.system).toEqual(spawned.requests.at(-1)!);
		expect(revived.tools).toBe(spawned.toolRequests.at(-1)!);
	});

	it("keeps a finished child in the Agent Hub when startup extensions append many entries", async () => {
		const cwd = makeTempDir();
		const parentFile = path.join(cwd, "parent.jsonl");
		await Bun.write(
			parentFile,
			`${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd })}\n`,
		);
		const childrenDir = path.join(cwd, "parent");
		fs.mkdirSync(childrenDir);
		let appendState = () => {};
		// A session_start extension that records its own state on startup.
		nextRecordingSession(
			() => ["base"],
			spawnResponses(),
			{ sessionStart: () => appendState() },
			undefined,
			(_recording, options) => {
				appendState = () => {
					for (let index = 0; index < 64; index++)
						options.sessionManager!.appendCustomEntry("ext-state", { index });
				};
			},
		);
		const result = await runChild(cwd, { sessionFile: parentFile, artifactsDir: childrenDir });
		expect(result.exitCode, result.error).toBe(0);

		const restored = new AgentRegistry();
		await registerPersistedSubagents(restored, parentFile);
		expect(restored.get("prompt-blocks")?.status).toBe("parked");
	});
});

describe("buildWakeRelayBody", () => {
	// A wake turn can yield an artifact and then fail on a later provider call. The observer seam
	// cannot drive a real yield, so pin the contract here: the notice reports the recorded artifact.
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
});

describe("fail-closed revival", () => {
	/** The factory's lock-free peek succeeds; the returned reviver runs later under the writer lock. */
	async function peeked() {
		const cwd = makeTempDir();
		const sessionFile = await createPersistedSession(cwd);
		const ref = createRef(sessionFile);
		const reviver = await reviverFor(cwd, ref);
		return { sessionFile, revive: () => reviver(ref) };
	}

	// Fail closed without minting: the missing path stays missing. The snapshot-read case deletes the
	// file inside open's own (single-shot) read, so only the publish-time re-read observes it.
	it.each([
		{ name: "between the peek and the locked open", inSnapshotRead: false },
		{ name: "between open's snapshot read and its adoption", inSnapshotRead: true },
	])("refuses a transcript deleted $name", async ({ inSnapshotRead }) => {
		const { sessionFile, revive } = await peeked();
		const originalReadText = FileSessionStorage.prototype.readText;
		if (!inSnapshotRead) await fs.promises.rm(sessionFile);
		else {
			vi.spyOn(FileSessionStorage.prototype, "readText").mockImplementationOnce(async function (
				this: FileSessionStorage,
				p: string,
			) {
				const text = await originalReadText.call(this, p);
				await fs.promises.rm(p);
				return text;
			});
		}

		await expect(revive()).rejects.toThrow(/ENOENT/);
		expect(await Bun.file(sessionFile).exists()).toBe(false);
	});

	// The parked transcript is evidence, not scratch space: it stays untouched. The contract comes
	// from the reopened file, not the stale peek capture.
	it.each([
		{ name: "truncated to header+session_init", keep: ["session", "session_init"], error: /no message history/ },
		{
			name: "replaced without its session_init",
			keep: ["session", "message"],
			error: /no persisted session contract/,
		},
	])("refuses a transcript $name without rewriting it", async ({ keep, error }) => {
		const { sessionFile, revive } = await peeked();
		const lines = (await Bun.file(sessionFile).text()).split("\n").filter(line => line.trim().length > 0);
		const kept = `${lines.filter(line => keep.some(type => line.startsWith(`{"type":"${type}"`))).join("\n")}\n`;
		await Bun.write(sessionFile, kept);

		await expect(revive()).rejects.toThrow(error);
		expect(await Bun.file(sessionFile).text()).toBe(kept);
	});

	// If this regresses, a child of a root resumed in its launch directory whose header names another directory by the
	// time it is reopened is built there, on the MCP manager, custom-tool paths, extensions and skills the main thread
	// prepared for the directory its earlier header selected.
	it.each([
		{ header: "unchanged", refused: false },
		{ header: "moved", refused: true },
	] as const)(
		"under --resume-in-cwd, with the child's header $header since the peek, refuses the revive: $refused",
		async ({ header, refused }) => {
			const launch = makeTempDir("@pi-revive-launch-");
			const project = makeTempDir("@pi-revive-project-");
			const moved = makeTempDir("@pi-revive-moved-");
			const sessionFile = await createPersistedSession(project);
			const ref = createRef(sessionFile);
			const reviver = await reviverFor(launch, ref, { resumedFromProject: project });
			if (header === "moved") {
				const lines = (await Bun.file(sessionFile).text()).split("\n");
				const rewritten = lines.map(line =>
					line.startsWith(`{"type":"session"`) ? JSON.stringify({ ...JSON.parse(line), cwd: moved }) : line,
				);
				await Bun.write(sessionFile, rewritten.join("\n"));
			}
			const created = stubCreate();
			cleanups.unshift(() => created.options?.sessionManager?.close());
			const open = SessionManager.open.bind(SessionManager);
			let closed = false;
			vi.spyOn(SessionManager, "open").mockImplementation(async (...args) => {
				const opened = await open(...args);
				if (args[0] === sessionFile) {
					const close = opened.close.bind(opened);
					vi.spyOn(opened, "close").mockImplementation(async () => {
						await close();
						closed = true;
					});
				}
				return opened;
			});

			if (refused) {
				await expect(reviver(ref)).rejects.toThrow("its recorded directory changed during revival");
				expect({ closed, built: created.spy.mock.calls.length }).toEqual({ closed: true, built: 0 });
			} else {
				await reviver(ref);
				// Control: the child shared the recorded project, so it runs in the launch directory.
				expect(created.options?.sessionManager?.getCwd()).toBe(path.resolve(launch));
			}
		},
	);

	it("stops the depth walk at the owning ACP root as it does at MAIN_AGENT_ID", async () => {
		AgentRegistry.resetGlobalForTests();
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [TASK_AGENT], projectAgentsDir: null });
		const cwd = makeTempDir("@pi-revive-acp-depth-");
		const mainChildFile = await createPersistedSession(cwd);
		const acpChildFile = await createPersistedSession(cwd);
		const acpGrandchildFile = await createPersistedSession(cwd);
		const capturedDepths: Record<string, number> = {};
		const revivedSessions: Record<string, ToolSession> = {};
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			cleanups.unshift(() => options?.sessionManager?.close());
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
		if (typeof mainReviver !== "function") throw new Error("Expected a persisted reviver");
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
		const acpFactory = createFactory(cwd, { rootAgentId: acpRootId });
		const acpChildReviver = await acpFactory(acpChildRef);
		if (typeof acpChildReviver !== "function") throw new Error("Expected a persisted reviver");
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
		if (typeof acpGrandchildReviver !== "function") throw new Error("Expected a persisted reviver");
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
			cleanups.unshift(() => options?.sessionManager?.close());
			capturedDepths[options?.agentId ?? "?"] = options?.taskDepth ?? -1;
			return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
		});

		const rootId = "acp:missing-parent-root";
		// "UnregisteredStub" is never registered: it stands in for the
		// incomplete session file the scan skipped, unlike the sibling test's
		// `acpChildRef`, which IS registered.
		const grandchildRef: AgentRef = { ...createRef(grandchildFile), id: "Grandchild", parentId: "UnregisteredStub" };
		const factory = createFactory(cwd, { rootAgentId: rootId });
		const reviver = await factory(grandchildRef);
		if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
		await reviver(grandchildRef);

		// 1 (self) + 1 for the unregistered stub the walk must still count,
		// not 1: the old depth-1 result is exactly what let a revived agent
		// below a mid-spawn stub spawn one level deeper than its real
		// position in the persisted tree allows.
		expect(capturedDepths.Grandchild).toBe(2);
		AgentRegistry.resetGlobalForTests();
	});

	it.each([1, 2])(
		"strips owner and collision ordinal %s from descendant naming while keeping the registry key",
		async ordinal => {
			const cwd = makeTempDir("@pi-revive-qualified-prefix-");
			const sessionFile = await createPersistedSession(cwd);
			let capturedOptions: CreateAgentSessionOptions | undefined;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				cleanups.unshift(() => options?.sessionManager?.close());
				capturedOptions = options;
				return { session: createRevivedSession([]).session } as CreateAgentSessionResult;
			});

			// The first collision keeps owner/Worker; further collisions add an
			// ordinal before Worker without changing its persisted filename.
			const ownerId = "AcpSessionB";
			const bareId = "Worker";
			const ref: AgentRef = {
				...createRef(sessionFile),
				id: qualifyPersistedAgentId(ownerId, bareId, ordinal),
				parentId: ownerId,
			};
			const reviver = await createFactory(cwd)(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			await reviver(ref);

			// The registry key stays qualified (needed for lookup/CAS on `ref.id`),
			// but the naming basis handed to `AgentOutputManager` for any FUTURE
			// descendant this revived agent spawns must be the bare id — otherwise
			// `runSubprocess` writes descendants under an `${ownerId}/`-prefixed
			// directory the persisted-agent scan never looks inside.
			expect(capturedOptions?.agentId).toBe(qualifyPersistedAgentId(ownerId, bareId, ordinal));
			expect(capturedOptions?.parentTaskPrefix).toBe(bareId);
		},
	);
});
