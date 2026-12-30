/**
 * Shared policy resolution and execution for task and eval subagents.
 *
 * The two public frontends deliberately retain their presentation concerns, but
 * every decision that affects what a child may run lives here.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { $env, isEnoent, logger, postmortem, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	resolveAgentModelSelection,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	getModelMatchPreferences,
	resolveModelOverride,
} from "../config/model-resolver";
import type { OAuthAccountPools } from "../config/account-pools";
import {
	type CompactionThresholdPair,
	validateAgentCompactionThresholdOverrides,
} from "../config/compaction-threshold";
import { type ServiceTierInheritSettingValue, validateAgentServiceTierOverrides } from "../config/service-tier";
import type { Settings } from "../config/settings";
import { isProviderEnabled, isUserSourceEnabled } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { spawnedSubagentSkills } from "../extensibility/skills";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import {
	type DisposalSource,
	type HeldArtifactsDir,
	registerHeldArtifactsDir,
} from "../internal-urls/registry-helpers";
import { MCPManager } from "../mcp/manager";
import { loadOverallPlanReference } from "../plan-mode/plan-handoff";
import planModeSubagentPrompt from "../prompts/system/plan-mode-subagent.md" with { type: "text" };
import subagentUserPromptTemplate from "../prompts/system/subagent-user-prompt.md" with { type: "text" };
import isolationRecoveryHintTemplate from "../prompts/tools/isolation-recovery-hint.md" with { type: "text" };
import salvagedChildHintTemplate from "../prompts/tools/salvaged-child-hint.md" with { type: "text" };
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { type SessionStorage, sessionTreeStorage } from "../session/session-storage";
import { listTranscriptTree } from "../session/session-transcript-tree";
import { AUTO_THINKING, type TaskEffort } from "@oh-my-pi/pi-tui/thinking";
import type { AcceptedModelAlias, ToolSession } from "../tools";
import { isIrcEnabled } from "../irc/messaging";
import { buildOutputValidator } from "../tools/output-schema-validator";
import { trackLateCleanup } from "../utils/late-cleanup";
import { type DiscoveryResult, discoverAgents, getAgent } from "./discovery";
import { type ExecutorOptions, runSubprocess, type SubagentToolResult } from "./executor";
import { liveAgentAccountPools, type SubagentSpawnerLiveInputs } from "./subagent-session-options";
import {
	applyEligibleNestedPatches,
	type IsolationContext,
	makeIsolationCommitMessage,
	mergeIsolatedChanges,
	nativeWorkspace,
	type OpenWorkspace,
	persistNestedPatches,
	prepareIsolationContext,
	renderIsolationSummary,
	runIsolatedSubprocess,
} from "./isolation-runner";
import { generateTaskName, sanitizeAgentId } from "./name-generator";
import { AgentOutputManager } from "./output-manager";
import { ovnfsWorkspace } from "./ovnfs";
import { resolveSpawnPolicy } from "./spawn-policy";
import { releaseAfterRunEnd } from "./run-end-release";
import { spawnRootSessionId } from "./root-session";
import { isBundledSeance, prepareSeance, type PreparedSeanceSession } from "./seance";
import { SEANCE_AGENT_NAME } from "./seance-policy";
import { type AgentDefinition, canSpawnAtDepth } from "./types";
import type {
	AgentProgress,
	SingleResult,
	StructuredSubagentOutput,
	StructuredSubagentSchemaMode,
	StructuredSubagentSchemaSource,
} from "@oh-my-pi/pi-tui/tools/task";
import type { WorkPoolYieldItem } from "./workpool-yield";
import { parseIsolationBackend } from "./worktree";

import {
	cfgIsolationBackend,
	cfgTaskAgentCompactionThresholdOverrides,
	cfgTaskAgentModelOverrides,
	cfgTaskAgentServiceTierOverrides,
	cfgTaskDisabledAgents,
	cfgTaskEnableLsp,
	cfgTaskIsolationApply,
	cfgTaskIsolationEnabled,
	cfgTaskIsolationMerge,
	cfgTaskMaxRecursionDepth,
	cfgTaskPerCallModel,
	ovnfsCommand,
	perCallModelEnabled,
} from "./settings";
import {
	assertPerCallModelApproved,
	parentModelGrantPattern,
	PerCallModelError,
	type PerCallModelGrants,
} from "./model-approval";

/** Final structured completion metadata returned for a schema-bearing run. */
export type StructuredSubagentSchemaResult = StructuredSubagentOutput;

/** A schema validation or extraction error attached to structured completion metadata. */
export type StructuredSubagentSchemaError = NonNullable<StructuredSubagentOutput["error"]>;

/** A selected schema paired with its source and enforcement mode. */
export interface StructuredSubagentSchemaResolution {
	schema: unknown;
	source: StructuredSubagentSchemaSource;
	mode: StructuredSubagentSchemaMode;
	outputSchemaOverridesAgent: boolean;
}

/** Isolation controls shared by the task and eval surfaces. */
export interface StructuredSubagentIsolationControls {
	requested?: boolean;
	merge?: "patch" | "branch";
	apply?: boolean;
}

/** Identity and presentation metadata supplied by the calling surface. */
export interface StructuredSubagentIdentity {
	/** A previously reserved output/registry id. */
	id?: string;
	/** Stable user-facing label used when allocating a new id. */
	label?: string;
}

/** One normalized child invocation. */
export interface StructuredSubagentRequest {
	session: ToolSession;
	invocationKind: "task" | "eval";
	assignment: string;
	context?: string;
	agent?: string;
	/** Preflight's exact alias; a delayed spawn must not look it up by name again. */
	acceptedModelAlias?: AcceptedModelAlias;
	/** Saved source session selected for the bundled seance agent. */
	sourceSession?: string;
	/**
	 * Model chosen by host code (SDK callers, `omp cleanse --model`) or, for the
	 * bundled seance agent, the override of its source session's saved model.
	 * Not gated by `task.perCallModel`.
	 */
	model?: string | string[];
	/**
	 * Per-call `model` from the model-facing surfaces (task items, eval `agent()`
	 * and `workpool()`): gated by `task.perCallModel`, exact-only, and limited to
	 * operator-approved models.
	 */
	perCallModel?: string;
	/**
	 * The model-facing `model` of a task call naming the `seance` agent. Honoured as
	 * the source-session override only when that name resolves to the bundled seance;
	 * a project or user agent shadowing the name gets it as a {@link perCallModel}.
	 */
	seanceModel?: string | string[];

	/** Presence, rather than truthiness, makes this the highest-priority schema. */
	outputSchema?: unknown;
	schemaMode?: StructuredSubagentSchemaMode;
	/**
	 * `false` = no output schema (caller, agent, or session) and no `yield` tool:
	 * the child's final assistant message is its result. An agent declaring
	 * `structured: true` keeps both, resolved as if this were `true`. Default `true`.
	 */
	structured?: boolean;
	/** Per-spawn thinking effort mapped onto the resolved model's supported range; overrides the agent's default selector. */
	effort?: TaskEffort;
	/** Caller's description of how open-ended the work is; steers the child's `auto` thinking classification. */
	solutionSpace?: string;
	identity?: StructuredSubagentIdentity;
	index?: number;
	parentToolCallId?: string;
	/** The parent's top-level call the spawn was requested under ({@link ExecutorOptions.spawnCallId}). */
	spawnCallId?: string;
	detached?: boolean;
	invokedAt?: number;
	acquiredAt?: number;
	isolation?: StructuredSubagentIsolationControls;
	/** The parent agent name forbidden from recursively spawning itself. */
	blockedAgent?: string;
	/** Preserve a completed temporary artifacts directory for an agent:// handle. */
	retainArtifacts?: boolean;
	/**
	 * Invoked instead of immediate cleanup when a temporary artifacts
	 * directory is retained (`retainArtifacts`). Callers that outlive this
	 * call — e.g. an async job body — take ownership of the returned
	 * disposal closure and MUST eventually run it once the retained handle
	 * is no longer needed, or the directory leaks for the process lifetime.
	 * The closure removes the directory only once the cleanup the run left
	 * going on (`ExecutorOptions.onCleanupDeferred`) is done.
	 */
	onArtifactsRetained?: (cleanup: () => Promise<void>) => void;
	/** Task UI agents keep live registry references; eval one-shots normally do not. */
	keepAlive?: boolean;
	/** Task frontends may inherit LSP; eval frontends normally set this false. */
	enableLsp?: boolean;
	/** Explicitly pass false for plan mode or invocation kinds that must not use IRC. */
	enableIrc?: boolean;
	/** `0` disables executor wall-clock timeout. Undefined inherits settings. */
	maxRuntimeMs?: number;
	/** Kernel-defined tools explicitly exposed to this child. */
	customTools?: CustomTool[];
	/** Workpool items accepted by the child yield tool during this turn. */
	workPoolYieldItems?: WorkPoolYieldItem[];
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	/** See {@link ExecutorOptions.onToolResult}. */
	onToolResult?: (result: SubagentToolResult) => void;
}

/** A normalized preflight result, reusable by tests and adapters. */
export interface EffectiveSubagentPolicy {
	discovery: DiscoveryResult;
	agentName: string;
	agent: AgentDefinition;
	acceptedModelAlias?: AcceptedModelAlias;
	effectiveAgent: AgentDefinition;
	modelOverride?: string[];
	/** Prepared read-only source fork for the bundled seance agent. */
	preparedSession?: PreparedSeanceSession;
	/** Explicit pre-expansion model role alias selected for this run. */
	modelRole?: string;
	/** No request, override or agent definition named the model: {@link modelOverride} is the parent session's. */
	modelInherited?: true;
	/** Extension routing note explaining a `before_subagent_spawn` model replacement. */
	modelRoute?: string;
	/** Exact-name `task.agentServiceTierOverrides` entry for this agent, applied after model resolution. */
	serviceTierOverride?: ServiceTierInheritSettingValue;
	/** Exact-name entry normalized to both child compaction threshold fields. */
	compactionThresholdOverride?: CompactionThresholdPair;
	/** Exact-name `task.agentAccountPools` entry: the only OAuth accounts the child may use, per listed provider. */
	oauthAccountPools?: OAuthAccountPools;
	/** Absent for a per-call `model`: a requested model that cannot run fails instead of falling back to the parent's. */
	parentActiveModelPattern?: string;
	/** Whether the child gets the `yield` tool; see {@link StructuredSubagentRequest.structured}. */
	structured: boolean;
	/** Present for a per-call `model`: every model the child sends to must stay approved by these grants. */
	perCallModelGrants?: PerCallModelGrants;
	schema: StructuredSubagentSchemaResolution;
	planMode: boolean;
	isIsolated: boolean;
	mergeMode: "patch" | "branch";
	applyChanges: boolean;
	enableLsp: boolean;
	enableIrc: boolean;
	/** Caller `effort` hint to apply; dropped when the agent's level comes from the user's `^model:level` tag. */
	effort?: TaskEffort;
}

/** Settled child execution plus data needed by the frontends' own rendering. */
export interface StructuredSubagentResult {
	result: SingleResult;
	policy: EffectiveSubagentPolicy;
	mergeSummary: string;
	changesApplied: boolean | null;
	artifactsDir: string;
	temporaryArtifacts: boolean;
}

/** Machine-readable failure category so adapters can retain their native errors. */
export class StructuredSubagentError extends Error {
	readonly kind: "preflight" | "isolation" | "execution";
	/** The child's settled result, when the child finished before a later step failed. */
	readonly result?: SingleResult;

	constructor(
		kind: "preflight" | "isolation" | "execution",
		message: string,
		options?: ErrorOptions & { result?: SingleResult },
	) {
		super(message, options);
		this.name = "StructuredSubagentError";
		this.kind = kind;
		this.result = options?.result;
	}
}

const PLAN_MODE_TOOLS = ["read", "grep", "glob", "web_search"] as const;

/** Stands in for the assignment while the template is formatted; `format()` leaves it untouched. */
const ASSIGNMENT_SLOT = "\u0000assignment\u0000";

/**
 * Render the subagent user prompt. Only the template is formatted: the assignment is inserted
 * afterwards with its interior whitespace intact (paragraph breaks, Markdown hard breaks, table
 * padding), so inline and file-backed instructions reach the subagent identically.
 */
export function renderSubagentUserPrompt(assignment: string): string {
	const text = assignment.trim().replace(/\r\n?/g, "\n");
	return prompt
		.render(subagentUserPromptTemplate, { assignment: ASSIGNMENT_SLOT })
		.replace(ASSIGNMENT_SLOT, () => text);
}

function trimToUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed || undefined;
}

function resolveSchema(
	request: StructuredSubagentRequest,
	agent: AgentDefinition,
	structured: boolean,
): StructuredSubagentSchemaResolution {
	const mode = request.schemaMode ?? request.session.outputSchemaMode ?? "permissive";
	if (!structured) {
		return { schema: undefined, source: "none", mode, outputSchemaOverridesAgent: false };
	}
	if (Object.hasOwn(request, "outputSchema")) {
		return { schema: request.outputSchema, source: "caller", mode, outputSchemaOverridesAgent: true };
	}
	if (agent.output !== undefined) {
		return { schema: agent.output, source: "agent", mode, outputSchemaOverridesAgent: false };
	}
	if (request.session.outputSchema !== undefined) {
		return { schema: request.session.outputSchema, source: "session", mode, outputSchemaOverridesAgent: false };
	}
	return { schema: undefined, source: "none", mode, outputSchemaOverridesAgent: false };
}

function createPlanModeAgent(agent: AgentDefinition): AgentDefinition {
	const tools = [...PLAN_MODE_TOOLS, ...(agent.tools ?? []).filter(tool => tool === "ast_grep")];
	return {
		...agent,
		systemPrompt: `${planModeSubagentPrompt}\n\n${agent.systemPrompt}`,
		tools,
		spawns: undefined,
		prewalk: undefined,
	};
}

function assertPlanControlsAllowed(request: StructuredSubagentRequest, planMode: boolean): void {
	if (!planMode) return;
	if (request.customTools?.length) {
		throw new StructuredSubagentError("preflight", "Eval-defined tools are unavailable in plan mode.");
	}
	const isolation = request.isolation;
	if (
		isolation &&
		(Object.hasOwn(isolation, "requested") || Object.hasOwn(isolation, "apply") || Object.hasOwn(isolation, "merge"))
	) {
		throw new StructuredSubagentError(
			"preflight",
			"Subagent isolation, apply, and merge controls are unavailable in plan mode.",
		);
	}
}

function assertDepthAndSpawnAllowed(request: StructuredSubagentRequest, agentName: string): void {
	const taskDepth = request.session.taskDepth ?? 0;
	const maxDepth = cfgTaskMaxRecursionDepth.get(request.session.settings);
	if (!canSpawnAtDepth(maxDepth, taskDepth)) {
		throw new StructuredSubagentError(
			"preflight",
			`Cannot spawn another agent at task depth ${taskDepth}; maximum depth is ${maxDepth}.`,
		);
	}
	const blockedAgent = request.blockedAgent ?? $env.PI_BLOCKED_AGENT;
	if (blockedAgent && blockedAgent === agentName) {
		throw new StructuredSubagentError(
			"preflight",
			`Cannot spawn ${blockedAgent} agent from within itself (recursion prevention). Use a different agent type.`,
		);
	}
	const spawnPolicy = resolveSpawnPolicy(request.session.getSessionSpawns());
	if (!spawnPolicy.enabled || (spawnPolicy.allowedAgents !== null && !spawnPolicy.allowedAgents.includes(agentName))) {
		throw new StructuredSubagentError(
			"preflight",
			`Cannot spawn '${agentName}'. Allowed: ${spawnPolicy.allowedErrorText}`,
		);
	}
}

/** Only blank strings and arrays containing nothing but blank strings are ordinary task placeholders. */
export function isBlankModelPlaceholder(value: unknown): boolean {
	return (
		(typeof value === "string" && value.trim() === "") ||
		(Array.isArray(value) && value.every(entry => typeof entry === "string" && entry.trim() === ""))
	);
}

/** The per-call gate's refusal for `invocationKind` calls, or `undefined` when `task.perCallModel` allows them. */
function perCallModelDisabledReason(settings: Settings, invocationKind: "task" | "eval"): string | undefined {
	if (perCallModelEnabled(settings, invocationKind)) return undefined;
	const mode = cfgTaskPerCallModel.get(settings);
	const operatorMode = cfgTaskPerCallModel.get(settings.grantAuthority());
	// Project settings can turn the gate off but never on, so name both values when they differ.
	const setting = mode === operatorMode ? mode : `${operatorMode}, project: ${mode}`;
	return `Per-call model is disabled for ${invocationKind} calls (task.perCallModel: ${setting}). Omit model to use the agent's configured model.`;
}

/**
 * A blank `model` is absence, not a selector: callers that emit JSON pad optional
 * fields with `""` or `[]`, and whitespace alone names no model.
 */
export function normalizeModelSelector<T>(model: T): T | undefined {
	if (typeof model === "string") return model.trim() === "" ? undefined : model;
	return Array.isArray(model) && model.length === 0 ? undefined : model;
}

/**
 * Why a per-call `model` cannot be used before dispatch: the `task.perCallModel` gate first, so a
 * caller is never told to fix a selector it may not send, then anything but one exact
 * `provider/model-id[:level]` selector. `undefined` when there is no problem.
 */
export function invalidModelSelectorReason(
	model: unknown,
	label: string,
	gate: { settings: Settings; invocationKind: "task" | "eval" },
): string | undefined {
	if (normalizeModelSelector(model) === undefined) return undefined;
	const disabled = perCallModelDisabledReason(gate.settings, gate.invocationKind);
	if (disabled) return disabled;
	if (
		typeof model !== "string" ||
		!/^[^\s/@,*?[\]{}]+\/[^\s,*?{}]+$/.test(model.trim()) ||
		// Settings make a legacy `pi/<custom role>` alias read as the role it names.
		resolveExplicitModelRole(model.trim(), gate.settings) !== undefined
	) {
		return `${label} has an invalid \`model\` value ${JSON.stringify(model)}. Use one exact provider/model-id selector, optionally followed by a supported :level. Role aliases, patterns, and candidate arrays are not accepted.`;
	}
	return undefined;
}

/** Gate, validate and approve a per-call `model`; returns the grants the running child stays held to. */
function preflightPerCallModel(
	request: StructuredSubagentRequest,
	selector: unknown,
	agent: AgentDefinition,
	hasModelOverride: boolean,
	userTaggedEffort: boolean,
	parentModelPattern: string | undefined,
): PerCallModelGrants {
	const { settings, modelRegistry } = request.session;
	const fail = (message: string): never => {
		throw new StructuredSubagentError("preflight", message);
	};
	if (request.model !== undefined) fail("A call cannot supply both a host model and a per-call model.");
	const disabled = perCallModelDisabledReason(settings, request.invocationKind);
	if (disabled) fail(disabled);
	if (isBundledSeance(agent)) fail(`Per-call model is not supported for the \`${SEANCE_AGENT_NAME}\` agent.`);
	if (hasModelOverride) {
		fail(
			`Per-call model conflicts with task.agentModelOverrides for agent "${agent.name}". Omit model to use the configured override.`,
		);
	}
	if (userTaggedEffort) {
		fail(
			`Per-call model conflicts with the user's \`^model:level\` tag for agent "${agent.name}". Omit model to use the tagged model and effort.`,
		);
	}
	const selectorProblem = invalidModelSelectorReason(selector, "The call", {
		settings,
		invocationKind: request.invocationKind,
	});
	if (selectorProblem) fail(selectorProblem);
	const perCallModel = selector as string;
	const grants: PerCallModelGrants = {
		settings,
		agentName: agent.name,
		agentModel: agent.model,
		agentSource: agent.source,
		parentModelPattern,
		matchPreferences: structuredClone(getModelMatchPreferences(settings.grantAuthority())),
	};
	// A cold registry is checked again in the executor once models are loaded.
	const available = modelRegistry?.getAvailable("all");
	if (!modelRegistry || !available?.length) return grants;
	const model = resolveModelOverride([perCallModel], { getAvailable: () => available }, settings, {
		exactOnly: true,
	}).model;
	// Discovery still running may add it; the executor checks again once the refresh settles.
	if (!model && modelRegistry.isBackgroundRefreshPending()) return grants;
	if (!model || modelKind(model) !== "chat") {
		throw new StructuredSubagentError(
			"preflight",
			model
				? `\`model\` ${JSON.stringify(perCallModel)} is a ${modelKind(model)} model; a subagent needs a chat model.`
				: `No available model matches \`model\` ${JSON.stringify(perCallModel)}. Use the exact provider/model-id and a supported thinking level. Stop and report an unavailable model instead of substituting another or dropping \`model\`.`,
		);
	}
	try {
		assertPerCallModelApproved(model, grants, modelRegistry);
	} catch (error) {
		if (error instanceof PerCallModelError) fail(error.message);
		throw error;
	}
	return grants;
}

/**
 * In-flight agent discovery, keyed by resolved cwd, the effective extension
 * roots and the provider/source toggles `discoverAgents` consults. Concurrent
 * preflights (task batch items, eval `agent()` fan-out) share one disk scan;
 * the entry is dropped when the scan settles, so any later call rescans and
 * policy resolution stays as fresh as before. A toggle flipped mid-scan changes
 * the key, so later callers rescan under the new policy. The live
 * `discoverAgents` binding is part of the entry so spies swapped mid-flight
 * never receive a stale result.
 */
const inflightDiscovery = new Map<string, { fn: typeof discoverAgents; promise: Promise<DiscoveryResult> }>();

function discoverAgentsShared(cwd: string, extensionRoots?: EffectiveExtensionRoots): Promise<DiscoveryResult> {
	const fn = discoverAgents;
	const policy = [
		isProviderEnabled("omp-plugins"),
		isProviderEnabled("claude-plugins"),
		isUserSourceEnabled("claude-plugins"),
		isUserSourceEnabled("claude"),
	].join(",");
	const key = `${path.resolve(cwd)}\0${policy}\0${JSON.stringify(extensionRoots ?? null)}`;
	const existing = inflightDiscovery.get(key);
	if (existing && existing.fn === fn) return existing.promise;
	const promise = fn(cwd, undefined, extensionRoots);
	const entry = { fn, promise };
	inflightDiscovery.set(key, entry);
	const clear = () => {
		if (inflightDiscovery.get(key) === entry) inflightDiscovery.delete(key);
	};
	promise.then(clear, clear);
	return promise;
}

function assertAcceptedModelAlias(authorization: AcceptedModelAlias | undefined, name: string): void {
	if (authorization && (authorization.agent.name !== name || !authorization.isValid())) {
		throw new StructuredSubagentError(
			"preflight",
			`Live model alias "${name}" is no longer authorized by its input.`,
		);
	}
}

/**
 * Resolve every policy shared by task and eval before allocating artifacts or
 * dispatching work. Callers translate {@link StructuredSubagentError} into
 * their own wire-level error surface.
 */
export async function resolveEffectiveSubagentPolicy(
	request: StructuredSubagentRequest,
): Promise<EffectiveSubagentPolicy> {
	// A per-call model is approved against the operator settings behind any overlay, so reload those too.
	await request.session.settings.reloadFromDisk({
		includeParents: request.perCallModel !== undefined || request.seanceModel !== undefined,
	});
	const spawnPolicy = resolveSpawnPolicy(request.session.getSessionSpawns());
	const agentName = request.agent?.trim() || spawnPolicy.defaultAgent;
	const planMode = request.session.getPlanModeState?.()?.enabled === true;
	if (agentName !== SEANCE_AGENT_NAME) assertPlanControlsAllowed(request, planMode);
	assertDepthAndSpawnAllowed(request, agentName);

	const discovery = await discoverAgentsShared(request.session.cwd, request.session.effectiveExtensionRoots?.());
	const sessionAgents = request.session.getSessionAgents?.() ?? [];
	const agents = [...discovery.agents, ...sessionAgents];
	const currentAgent = request.acceptedModelAlias ? undefined : getAgent(agents, agentName);
	const acceptedModelAlias =
		request.acceptedModelAlias ??
		(currentAgent ? undefined : request.session.authorizeModelAliasForToolCall?.(agentName));
	assertAcceptedModelAlias(acceptedModelAlias, agentName);
	const agent = acceptedModelAlias?.agent ?? currentAgent;
	if (!agent) {
		const available = agents.map(candidate => candidate.name).join(", ") || "none";
		const searched = discovery.searchedDirs?.map(dir => shortenPath(dir)).join(", ") || "none";
		throw new StructuredSubagentError(
			"preflight",
			`Unknown agent "${agentName}". Available: ${available}. Searched: ${searched}`,
		);
	}
	const disabledAgents = cfgTaskDisabledAgents.get(request.session.settings);
	if (disabledAgents.includes(agentName)) {
		const enabled = agents
			.filter(candidate => !disabledAgents.includes(candidate.name))
			.map(candidate => candidate.name);
		throw new StructuredSubagentError(
			"preflight",
			`Agent "${agentName}" is disabled in settings. Enable it via /agents, or use a different agent type.${enabled.length > 0 ? ` Available: ${enabled.join(", ")}` : ""}`,
		);
	}
	if (agentName === SEANCE_AGENT_NAME && !isBundledSeance(agent)) assertPlanControlsAllowed(request, planMode);
	let preparedSeance: { modelPatterns: string[]; session: PreparedSeanceSession } | undefined;
	if (isBundledSeance(agent)) {
		try {
			preparedSeance = await prepareSeance({
				session: request.session,
				storage: sessionTreeStorage(request.session),
				invocationKind: request.invocationKind,
				agent,
				sourceSession: request.sourceSession,
				model: request.seanceModel ?? request.model,
				planMode,
				isolationRequested: request.isolation?.requested === true,
				hasCustomTools: (request.customTools?.length ?? 0) > 0,
			});
		} catch (error) {
			throw new StructuredSubagentError(
				"preflight",
				error instanceof Error ? error.message : "The bundled seance agent rejected this invocation.",
				{ cause: error },
			);
		}
	}

	const effectiveAgent = planMode ? createPlanModeAgent(agent) : agent;
	// An agent declaring `structured: true` keeps its result contract when the caller opts out (`task.structured` off).
	const structured = request.structured !== false || effectiveAgent.structured === true;
	const schema = resolveSchema(request, effectiveAgent, structured);
	if (schema.source === "caller" || (schema.source !== "none" && schema.mode === "strict")) {
		const { error } = buildOutputValidator(schema.schema);
		if (error) {
			const scope =
				schema.source === "caller" ? (schema.mode === "strict" ? "strict caller" : "caller") : "strict effective";
			throw new StructuredSubagentError("preflight", `Invalid ${scope} output schema: ${error}`);
		}
	}
	const agentModelOverrides = cfgTaskAgentModelOverrides.get(request.session.settings);
	const agentServiceTierOverrides = validateAgentServiceTierOverrides(
		cfgTaskAgentServiceTierOverrides.get(request.session.settings),
	);
	const serviceTierOverride = Object.hasOwn(agentServiceTierOverrides, agentName)
		? agentServiceTierOverrides[agentName]
		: undefined;
	const compactionThresholdOverrides = validateAgentCompactionThresholdOverrides(
		cfgTaskAgentCompactionThresholdOverrides.get(request.session.settings),
	);
	const compactionThresholdOverride = Object.hasOwn(compactionThresholdOverrides, agentName)
		? compactionThresholdOverrides[agentName]
		: undefined;
	const oauthAccountPools = liveAgentAccountPools(request.session.settings, agentName);
	const hasPreparedSeance = preparedSeance !== undefined;
	// Interpret the original seance value using this same resolved agent that dispatch will execute.
	// Custom agents get ordinary task placeholders; bundled seance retains every explicit override.
	const perCallSelector: unknown =
		request.perCallModel ??
		(isBundledSeance(agent) || (request.invocationKind === "task" && isBlankModelPlaceholder(request.seanceModel))
			? undefined
			: request.seanceModel);
	const parentActiveModel = request.session.getActiveModel?.();
	const userTaggedEffort =
		(acceptedModelAlias !== undefined || sessionAgents.includes(agent)) &&
		agent.thinkingLevel !== undefined &&
		agent.thinkingLevel !== AUTO_THINKING &&
		agent.model?.[0]?.endsWith(`:${agent.thinkingLevel}`) === true;
	const perCallModelGrants =
		perCallSelector === undefined
			? undefined
			: preflightPerCallModel(
					request,
					perCallSelector,
					agent,
					Object.hasOwn(agentModelOverrides, agentName),
					userTaggedEffort,
					// A multi-upstream or otherwise richer parent route cannot grant a simpler selector.
					parentActiveModel
						? parentModelGrantPattern(parentActiveModel)
						: request.session.getActiveModelString?.(),
				);
	// A child that inherits the parent's model asks for the parent's requested model with the candidates its list
	// gave it, so it can serve where the parent can; the requested model alone stands in for a child model
	// without working credentials.
	const inheritedModelPatterns =
		hasPreparedSeance || perCallModelGrants ? undefined : request.session.getRequestedModelPatterns?.();
	const parentActiveModelPattern = inheritedModelPatterns?.[0];
	const modelResolution = {
		requestModel: preparedSeance?.modelPatterns ?? request.model,
		settingsOverride: hasPreparedSeance ? undefined : agentModelOverrides[agentName],
		agentModel: hasPreparedSeance ? undefined : effectiveAgent.model,
		settings: request.session.settings,
		activeModelPattern: inheritedModelPatterns,
		fallbackModelPattern: hasPreparedSeance ? undefined : request.session.getModelString?.(),
	};
	// Role identity and patterns come from one call so they cannot be derived
	// from different sources: the expansion below discards the alias, and the
	// child's inherited retry-fallback chain is keyed off the role. A per-call
	// model is already one exact selector and stays literal, never a role alias.
	const {
		patterns: modelOverride,
		role: modelRole,
		inherited: modelInherited,
	} = perCallModelGrants
		? { patterns: [(perCallSelector as string).trim()], role: undefined, inherited: undefined }
		: resolveAgentModelSelection(modelResolution);
	const isolationEnabled = cfgTaskIsolationEnabled.get(request.session.settings);
	const isIsolated = request.isolation?.requested === true;
	if (isIsolated && !isolationEnabled) {
		throw new StructuredSubagentError(
			"preflight",
			"Subagent isolated execution requires task.isolation.enabled; it is currently false.",
		);
	}
	return {
		discovery,
		agentName,
		agent,
		acceptedModelAlias,
		effectiveAgent,
		modelOverride,
		preparedSession: preparedSeance?.session,
		modelRole,
		modelInherited,
		serviceTierOverride,
		compactionThresholdOverride,
		oauthAccountPools,
		parentActiveModelPattern,
		perCallModelGrants,
		structured,
		schema,
		planMode,
		isIsolated,
		mergeMode: request.isolation?.merge ?? cfgTaskIsolationMerge.get(request.session.settings),
		applyChanges:
			request.isolation?.apply ??
			(request.invocationKind === "task" ? cfgTaskIsolationApply.get(request.session.settings) : true),
		enableLsp:
			preparedSeance === undefined &&
			!planMode &&
			(request.enableLsp ?? ((request.session.enableLsp ?? true) && cfgTaskEnableLsp.get(request.session.settings))),
		enableIrc:
			preparedSeance === undefined &&
			!planMode &&
			(request.enableIrc ??
				(request.session.enableIrc !== false &&
					isIrcEnabled(request.session.settings, request.session.taskDepth ?? 0))),
		effort: userTaggedEffort ? undefined : request.effort,
	};
}

/**
 * Fire `before_subagent_spawn` for an actual child dispatch. Kept out of
 * {@link resolveEffectiveSubagentPolicy} because frontends run that as a
 * side-effect-free preflight too; stateful routing handlers must see exactly
 * one event per spawned child.
 */
async function applySpawnHook(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
): Promise<EffectiveSubagentPolicy> {
	if (policy.preparedSession !== undefined) return policy;
	const emit = request.session.emitBeforeSubagentSpawn;
	if (!emit) return policy;
	const spawnKey =
		request.identity?.id ??
		request.identity?.label ??
		(request.parentToolCallId !== undefined ? `${request.parentToolCallId}:${request.index ?? 0}` : undefined);
	const spawnResult = await emit(
		{
			type: "before_subagent_spawn",
			agent: policy.agentName,
			invocationKind: request.invocationKind,
			modelRole: policy.modelRole,
			patterns: policy.modelOverride ?? [],
			spawnKey,
		},
		request.signal,
	);
	if (spawnResult?.block) {
		throw new StructuredSubagentError("preflight", spawnResult.reason ?? "Subagent spawn blocked by extension.");
	}
	if (spawnResult?.model === undefined) return policy;
	const replacement = resolveConfiguredModelPatterns(spawnResult.model, request.session.settings);
	if (replacement.length === 0) return policy;
	// The hook named the replacement, so the child no longer runs the parent's model.
	return { ...policy, modelOverride: replacement, modelRoute: spawnResult.note, modelInherited: undefined };
}

/** Reserve a session-global agent id only after preflight has succeeded. */
export async function reserveStructuredSubagentId(
	session: ToolSession,
	identity: StructuredSubagentIdentity | undefined,
): Promise<string> {
	if (identity?.id) return identity.id;
	const manager =
		session.agentOutputManager ??
		new AgentOutputManager(session.getArtifactsDir ?? (() => null), { storage: sessionTreeStorage(session) });
	session.agentOutputManager ??= manager;
	return manager.allocate(sanitizeAgentId(identity?.label) ?? generateTaskName());
}

interface ArtifactLease {
	sessionFile: string | null;
	artifactsDir: string;
	/** Where the leased subagents' transcripts are written: see {@link sessionTreeStorage}. */
	storage: SessionStorage;
	temporary: boolean;
	/**
	 * A temporary lease's place in the artifacts-dir set, which `agent://`, `history://` and `artifact://` read. Its
	 * parent session holds it until it ends: a message to the parent can point into the lease (a retained result, a
	 * salvaged failure, an isolation recovery). Removing the lease ends it at once.
	 */
	registration: HeldArtifactsDir | undefined;
}

async function leaseArtifacts(
	session: ToolSession,
	invocationKind: StructuredSubagentRequest["invocationKind"],
): Promise<ArtifactLease> {
	const sessionFile = session.getSessionFile();
	const storage = sessionTreeStorage(session);
	if (sessionFile) {
		// Beside the parent's transcript, on the parent's store. The first write
		// that needs it makes it: the subagent's transcript, whose refused
		// writes its session keeps and sends again, or an output file, whose
		// failure is logged. A store that refuses writes never fails the launch
		// here.
		const artifactsDir = sessionFile.slice(0, -6);
		return { sessionFile, artifactsDir, storage, temporary: false, registration: undefined };
	}
	const artifactsDir = path.join(
		os.tmpdir(),
		`${invocationKind === "eval" ? "omp-eval-agent" : "omp-task"}-${Snowflake.next()}`,
	);
	await fs.mkdir(artifactsDir, { recursive: true });
	const registration = registerHeldArtifactsDir(artifactsDir);
	registration.holdUntilDisposed(session);
	return { sessionFile: null, artifactsDir, storage, temporary: true, registration };
}

/**
 * How long a process exit waits for a child that is still shutting down before it removes that child's lease. The
 * wait runs with the exit's other cleanup callbacks, so the ones that start after those (a SQL store's lease release)
 * wait for it too: a child that never finishes must not hold them for the exit's whole cleanup deadline.
 */
export const CHILD_SHUTDOWN_EXIT_WAIT_MS = 2_000;

/**
 * Keep a process exit waiting for `work`, within the exit's cleanup deadline, until it settles; with `boundMs`, for
 * that long at most.
 */
function holdExitUntil(id: string, work: Promise<void>, boundMs?: number): void {
	const hold = boundMs === undefined ? () => work : () => settledWithin(work, boundMs);
	const stop = postmortem.register(id, hold, { exitOnly: true });
	void work.then(stop, stop);
}

/** `work`, or nothing once `ms` have passed first. */
async function settledWithin(work: Promise<void>, ms: number): Promise<void> {
	const elapsed = Promise.withResolvers<void>();
	const timer = setTimeout(elapsed.resolve, ms);
	try {
		await Promise.race([work, elapsed.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Remove a temporary lease: the transcripts of the subagents it held, then the
 * directory with their tool artifacts. The task executor writes those
 * transcripts (`<lease>/<Id>.jsonl`, `<lease>/<Id>/<Id.Sub>.jsonl`) through
 * the lease's storage, which keeps them as rows rather than files under
 * `session.storage: sql`, so removing the directory alone would leave them in
 * the database. A process exit waits for the removal: it often starts as a session ends, just before the exit.
 */
function removeTemporaryLease(lease: ArtifactLease): Promise<void> {
	const removal = removeTemporaryLeaseNow(lease);
	holdExitUntil(`artifacts-removal:${lease.artifactsDir}`, removal);
	return removal;
}

async function removeTemporaryLeaseNow(lease: ArtifactLease): Promise<void> {
	try {
		const { storage } = lease;
		// A key-indexed store lists only directories it loaded: the lease's, which its subagents wrote through this store.
		await storage.load?.({ dirs: [lease.artifactsDir] });
		for (const transcript of listTranscriptTree(storage, lease.artifactsDir)) {
			try {
				await storage.unlink(transcript);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
		}
		await fs.rm(lease.artifactsDir, { recursive: true, force: true });
	} finally {
		// Also when a removal step failed: the lease is no longer anyone's to read.
		lease.registration?.end();
	}
}

/**
 * `cleanup`, held back until the run's deferred cleanup settles either way: a child still shutting down may write to
 * the lease until then. A process exit waits for it, for {@link CHILD_SHUTDOWN_EXIT_WAIT_MS} at most: a child that
 * has not finished shutting down by then keeps its lease. Made here, not in {@link runStructuredSubagent}, so a job
 * that keeps the closure keeps nothing of the run. Exported for the exit test of a SQL store's lease release.
 */
export function afterDeferredCleanup(
	pending: Promise<void>,
	cleanup: () => Promise<void>,
	artifactsDir: string,
): () => Promise<void> {
	return () => {
		const work = pending.then(cleanup, cleanup);
		holdExitUntil(`artifacts-release:${artifactsDir}`, work, CHILD_SHUTDOWN_EXIT_WAIT_MS);
		return work;
	};
}

/** A temporary lease's two holders: it goes once both let go ({@link holdTemporaryLease}). */
interface TemporaryLeaseHolds {
	/** The run's result, which can point into the lease (`agent://<id>`) until whoever received it lets go. */
	releaseResult: () => Promise<void>;
	/** The run's agent, which writes its transcript (`<Id>.jsonl`) there for as long as it lives. */
	releaseAgent: () => Promise<void>;
}

/**
 * Remove a temporary lease only once both its result and its agent let go of it. A kept-alive child goes on writing its
 * transcript to the lease after its run returns: removing the lease with the result made the directory again under it,
 * and nothing removed it after that. Each release returns the removal once both have let go.
 */
function holdTemporaryLease(lease: ArtifactLease): TemporaryLeaseHolds {
	let holders = 2;
	let removal: Promise<void> | undefined;
	const holder = (): (() => Promise<void>) => {
		let released = false;
		return () => {
			if (!released) {
				released = true;
				holders--;
				if (holders === 0) removal = removeTemporaryLease(lease);
			}
			return removal ?? Promise.resolve();
		};
	};
	return { releaseResult: holder(), releaseAgent: holder() };
}

/**
 * Hand a retained temporary lease's result hold to the session its result went to: the session reads the lease
 * (`agent://<id>`) until it is disposed, and lets go then, or at once when its disposal has begun. A session that cannot
 * report its disposal keeps the lease for the life of the process, as every retained lease was kept before. A
 * module-level function, not a closure in the caller, so the callback keeps nothing of the run or its job.
 */
export function releaseResultWithSession(
	session: DisposalSource,
	releaseResult: () => Promise<void>,
	context: { artifactsDir: string } | { agentId: string },
): void {
	const release = (): void => trackLateCleanup(releaseResult(), { resource: "artifacts", ...context });
	if (session.isDisposed?.()) {
		release();
		return;
	}
	session.registerDisposeCallback?.(release);
}

/**
 * Agents are rediscovered on every spawn, but the session's skill list is
 * fixed at startup. Rediscover skills once when an agent autoloads a skill the
 * session has not seen, so a skill added after startup is not silently dropped.
 */
async function refreshSkillsForAutoload(session: ToolSession, agent: AgentDefinition): Promise<void> {
	const names = agent.autoloadSkills;
	if (!names?.length || !session.refreshSkills) return;
	const known = new Set((session.skills ?? []).map(skill => skill.name));
	if (names.every(name => known.has(name))) return;
	await session.refreshSkills();
}

/**
 * The live inputs of a subagent build, as `session` holds them: what a spawn of `session` passes, and
 * what a cold revive of such a subagent takes while `session` is its live parent. The spawner applies its
 * own policy over them (a restricted contract, MCP off).
 */
export function subagentLiveInputs(session: ToolSession): SubagentSpawnerLiveInputs {
	return {
		costGate: session.costGate,
		getApiKey: session.getApiKey,
		authStorage: session.authStorage,
		modelRegistry: session.modelRegistry,
		settings: session.settings,
		asyncJobManager: session.asyncJobManager,
		inheritedSessionAgents: session.getSessionAgents?.(),
		mcpManager: session.mcpManager,
		contextFiles: session.contextFiles,
		noContextFiles: session.noContextFiles,
		// A kept-alive subagent keeps this list while it can be revived: the one copy its siblings on this thread share.
		skills: spawnedSubagentSkills(session.skills),
		workspaceTree: session.workspaceTree,
		promptTemplates: session.promptTemplates,
		rules: session.rules,
		// The provider itself, never bound to `session`: the child's revive capture outlives its
		// parking, so a bound copy would keep this parent's whole session graph alive for as long as
		// the child can be revived.
		extensionRoots: session.effectiveExtensionRoots,
		preloadedExtensionPaths: session.extensionPaths,
		preloadedPreparedExtensions: session.preparedExtensions,
		preloadedCustomToolPaths: session.customToolPaths,
		localProtocolOptions: sessionLocalProtocolOptions(session),
		parentArtifactManager: session.getArtifactManager?.() ?? undefined,
		parentHindsightSessionState: session.getHindsightSessionState?.(),
		parentMnemopiSessionState: session.getMnemopiSessionState?.(),
		parentTelemetry: session.getTelemetry?.(),
	};
}

/**
 * The policy fields a subagent build takes from `session`, its spawner: its credential source and workspace roots.
 * A cold revive takes them from the live parent the same way.
 */
export function subagentSpawnerPolicy(
	session: ToolSession,
): Pick<ExecutorOptions, "additionalDirectories" | "credentialSourceSessionId"> {
	return {
		additionalDirectories: session.additionalDirectories,
		credentialSourceSessionId: session.getCredentialSourceSessionId?.(),
	};
}

function buildExecutorOptions(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
	lease: ArtifactLease,
	id: string,
): ExecutorOptions {
	const { session } = request;
	const preparedSession = policy.preparedSession;
	const live = subagentLiveInputs(session);
	const restrictToolNames = preparedSession !== undefined || policy.planMode || session.restrictToolNames === true;
	const enableMCP = !restrictToolNames && (session.enableMCP ?? true);
	return {
		...live,
		cwd: session.cwd,
		...subagentSpawnerPolicy(session),
		agent: policy.effectiveAgent,
		task: renderSubagentUserPrompt(request.assignment),
		assignment: request.assignment.trim(),
		preparedSession,
		context: request.context?.trim() || undefined,
		planReference: undefined,
		// Task `name` is the spawn handle (id allocation). Eval `label` is a
		// real UI description. Copy it only for eval so generateTaskLabel can run.
		description: request.invocationKind === "eval" ? trimToUndefined(request.identity?.label) : undefined,
		index: request.index ?? 0,
		parentToolCallId: request.parentToolCallId,
		spawnCallId: request.spawnCallId,
		detached: request.detached,
		id,
		taskDepth: session.taskDepth ?? 0,
		invokedAt: request.invokedAt,
		acquiredAt: request.acquiredAt,
		modelOverride: policy.modelOverride,
		modelRole: policy.modelRole,
		modelInherited: policy.modelInherited,
		modelRoute: policy.modelRoute,
		serviceTierOverride: policy.serviceTierOverride,
		compactionThresholdOverride: policy.compactionThresholdOverride,
		oauthAccountPools: policy.oauthAccountPools,
		parentActiveModelPattern: policy.parentActiveModelPattern,
		perCallModelGrants: policy.perCallModelGrants,
		thinkingLevel: policy.effectiveAgent.thinkingLevel,
		effort: policy.effort,
		solutionSpace: request.solutionSpace?.trim() || undefined,
		structured: policy.structured,
		...(policy.schema.source === "none"
			? {}
			: {
					outputSchemaSource: policy.schema.source,
					outputSchema: policy.schema.schema,
					outputSchemaOverridesAgent: policy.schema.outputSchemaOverridesAgent,
					outputSchemaMode: policy.schema.mode,
				}),
		sessionFile: lease.sessionFile,
		sessionStorage: lease.storage,
		persistArtifacts: !lease.temporary,
		artifactsDir: lease.artifactsDir,
		enableLsp: policy.enableLsp,
		enableIrc: policy.enableIrc,
		maxRuntimeMs: request.maxRuntimeMs,
		restrictToolNames,
		keepAlive: request.keepAlive,
		signal: request.signal,
		eventBus: session.eventBus,
		subagentEventBus: session.subagentEventBus,
		onProgress: request.onProgress,
		onToolResult: request.onToolResult,
		mcpManager: enableMCP ? (live.mcpManager ?? MCPManager.instance()) : undefined,
		mcpToolScope: session.mcpToolScope,
		enableMCP,
		customTools: request.customTools,
		workPoolYieldItems: request.workPoolYieldItems,
		// Parent snapshot forwarded for perf; the child still merges its own
		// resources_discover contributions (executor.ts, session-tools.ts).
		mergeDiscoveredSkillPaths: true,
		// Autoload runs after session start, outside the seance isolation options.
		// Names only: the executor resolves them against the child session's
		// merged skill set after startup `resources_discover`, so child-discovered
		// or child-replaced skills autoload correctly (executor.ts).
		autoloadSkillNames: preparedSession ? undefined : (policy.agent.autoloadSkills ?? []),
		// Root policy and module paths have separate jobs: the live policy drives
		// recursive sub-discovery; preloaded paths only avoid re-scanning/reusing
		// parent-bound extension instances while constructing the child.
		preloadedExtensionPaths: restrictToolNames ? [] : live.preloadedExtensionPaths,
		preloadedCustomToolPaths: restrictToolNames ? [] : live.preloadedCustomToolPaths,
		parentArtifactManager: preparedSession ? undefined : live.parentArtifactManager,
		parentAgentId: session.getAgentId?.() ?? MAIN_AGENT_ID,
		rootSessionId: spawnRootSessionId(session),
		parentPromptCacheKey: session.getPromptCacheKey?.(),
		parentServiceTier: session.getServiceTierByFamily ? (session.getServiceTierByFamily() ?? null) : undefined,
	};
}

async function loadPlanReference(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
): Promise<{ path: string; content: string } | undefined> {
	if (policy.planMode || policy.preparedSession !== undefined) return undefined;
	return loadOverallPlanReference(
		request.session.getPlanReferencePath?.() ?? "local://PLAN.md",
		sessionLocalProtocolOptions(request.session),
	);
}

/** Isolated runs work in ovnfs checkouts when `isolation.backend` is auto and ovnfs is found, else in native clones. */
function openIsolatedWorkspace(settings: Settings): OpenWorkspace {
	const backend = cfgIsolationBackend.get(settings);
	const ovnfs = backend === "auto" ? ovnfsCommand(settings) : undefined;
	return ovnfs ? ovnfsWorkspace(ovnfs) : nativeWorkspace(parseIsolationBackend(backend));
}

function buildFailureResult(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
	id: string,
	startedAt: number,
) {
	return (error: unknown): SingleResult => {
		const message = error instanceof Error ? error.message : String(error);
		return {
			index: request.index ?? 0,
			id,
			agent: policy.agent.name,
			agentSource: policy.agent.source,
			task: renderSubagentUserPrompt(request.assignment),
			assignment: request.assignment.trim(),
			description: request.invocationKind === "eval" ? trimToUndefined(request.identity?.label) : undefined,
			exitCode: 1,
			output: "",
			stderr: message,
			truncated: false,
			durationMs: Date.now() - startedAt,
			tokens: 0,
			requests: 0,
			modelOverride: policy.modelOverride,
			modelRole: policy.modelRole,
			error: message,
		};
	};
}

/**
 * Paths of the on-disk nested patches for `result`. The isolation runner
 * writes them before tearing the workspace down; a result that carries
 * `nestedPatches` without paths (older producers, direct callers) is written
 * here as a fallback. Returns the paths and a note when that fallback failed.
 */
async function resolveNestedPatchPaths(
	result: SingleResult,
	artifactsDir: string,
): Promise<{ paths: string[]; failure?: string }> {
	if (result.nestedPatchPaths) return { paths: result.nestedPatchPaths };
	try {
		return { paths: await persistNestedPatches(artifactsDir, result.id, result.nestedPatches ?? []) };
	} catch (error) {
		return { paths: [], failure: error instanceof Error ? error.message : String(error) };
	}
}

/** Recovery hint appended to an isolated run's failure: every preserved artifact, and the nested-persist fallback failure when there is one. */
async function isolationRecoveryHint(result: SingleResult, artifactsDir: string): Promise<string> {
	const nested = await resolveNestedPatchPaths(result, artifactsDir);
	const hint = prompt.render(isolationRecoveryHintTemplate, {
		patchPath: result.patchPath,
		nestedPatchPaths: nested.paths,
		nestedFailure: nested.failure,
		branchName: result.branchName,
	});
	return hint ? ` ${hint}` : "";
}

/**
 * Summary for an isolated run whose changes are captured but deliberately not
 * applied (`task.isolation.apply=false`). Every captured artifact is named:
 * the root patch only when it holds changes, and each nested-repo patch file,
 * so the parent knows exactly where the work lives.
 */
function describeCapturedChanges(result: SingleResult): string {
	const nestedPatchPaths = result.nestedPatchPaths ?? [];
	return renderIsolationSummary({
		kind: "captured",
		branchName: result.branchName,
		rootPatchPath: result.hasRootChanges === false ? undefined : result.patchPath,
		nestedCount: nestedPatchPaths.length || (result.nestedPatches?.length ?? 0),
		nestedPatchPaths,
	});
}

function attachStructuredOutputMetadata(result: SingleResult, schema: StructuredSubagentSchemaResolution): void {
	if (schema.source === "none") {
		delete result.structuredOutput;
		return;
	}
	if (result.structuredOutput) return;
	// The executor attaches metadata for every payload it validated, so a
	// failed run reaching here never submitted one: the model stream died, the
	// run was cancelled, or the agent exited without yielding. That is not a
	// schema verdict — `result.output` is partial prose, not a payload — and
	// labelling it "invalid" reported provider errors as schema failures with
	// the half-streamed text as the offending data (production 2026-09-21).
	if (result.exitCode !== 0) {
		result.structuredOutput = {
			source: schema.source,
			mode: schema.mode,
			status: "unavailable",
			...(result.error ? { error: result.error } : {}),
		};
		return;
	}
	let fallbackData: unknown = result.output;
	try {
		fallbackData = JSON.parse(result.output);
	} catch {}
	result.structuredOutput = {
		source: schema.source,
		mode: schema.mode,
		status: "valid",
		data: fallbackData,
		...(result.error ? { error: result.error } : {}),
	};
}

/** Name a settled child's exit status and artifact for a post-settle failure message. */
function describeSalvagedWork(result: SingleResult): string {
	const hint = prompt.render(salvagedChildHintTemplate, {
		aborted: result.aborted,
		abortReason: result.abortReason,
		exitCode: result.exitCode,
		error: result.error,
		id: result.id,
		outputPath: result.outputPath,
	});
	return `\n${hint.trim()}`;
}

/**
 * The release hook of a run whose kept-alive agent holds its temporary lease: let go of that hold, then run `then` (a
 * seance's own release, or the agent's hold on the lease's removal) when there is one. Made here, not in
 * {@link runStructuredSubagent}, whose scope holds the parent session: the lifecycle keeps the hook for the agent's life,
 * and a parked child keeps nothing of its spawner.
 */
function leaseHoldRelease(releaseAgentHold: () => void, then: (() => Promise<void>) | undefined): () => Promise<void> {
	return () => {
		releaseAgentHold();
		return then ? then() : Promise.resolve();
	};
}

/** Whether the lifecycle took a run's release hook with its agent; `onAdopted` says it did. */
interface HookAdoption {
	adopted: boolean;
	readonly onAdopted: () => void;
}

/** A {@link HookAdoption} made here, not in {@link runStructuredSubagent}, for the reason {@link leaseHoldRelease} is. */
function hookAdoption(): HookAdoption {
	const adoption: HookAdoption = {
		adopted: false,
		onAdopted: () => {
			adoption.adopted = true;
		},
	};
	return adoption;
}

/**
 * Execute a validated subagent. Preflight errors occur before any artifact
 * lease or child dispatch; callers keep responsibility for their result text.
 */
export async function runStructuredSubagent(request: StructuredSubagentRequest): Promise<StructuredSubagentResult> {
	const policy = await applySpawnHook(request, await resolveEffectiveSubagentPolicy(request));
	const lease = await leaseArtifacts(request.session, request.invocationKind);
	const cleanupArtifacts = (): Promise<void> => removeTemporaryLease(lease);
	// A seance's temporary artifacts end with its agent, but this run's end
	// still publishes its result there: a release of the agent as its run
	// finishes removes them only once this run has ended.
	const artifactsRelease =
		policy.preparedSession !== undefined && lease.temporary ? releaseAfterRunEnd(cleanupArtifacts) : undefined;
	// Any other temporary lease goes once its result and its agent let go of it.
	const temporaryHolds = lease.temporary && !artifactsRelease ? holdTemporaryLease(lease) : undefined;
	// A kept-alive agent goes on being read at its lease after this run, also once the parent session ends (a parked
	// subagent's session ends while its child lives on), so it holds the lease until its lifecycle's final release.
	// The lifecycle calls the release hook then, when it adopted this run's agent with it (`onReleaseAdopted`); the
	// executor calls it on each other path that ends the run's session, and the `finally` lets go for the rest (a launch
	// refused because another agent holds the id never has a session).
	const releaseAgentHold = lease.registration?.hold();
	const adoption = hookAdoption();
	let changesApplied: boolean | null = null;
	let mergeSummary = "";
	let requiresRecoveryArtifacts = false;
	let completedSuccessfully = false;
	let hasValidStructuredOutput = false;
	let deferredCleanup: Promise<void> | undefined;
	/** An isolated run's IRC wake hold, kept until its merge is over (the `finally`). */
	let releaseIrcWakes: (() => void) | undefined;
	// Set once the child returns: every later step (structured-output
	// metadata, isolation merge, nested patch apply) can still throw, and the
	// failure must carry the exit status and artifact the child produced.
	let settled: SingleResult | undefined;
	let retainSalvagedArtifact = false;
	const onSubprocessResult =
		request.invocationKind === "eval"
			? (result: SingleResult) => request.session.recordEvalSubagentUsage?.(result.usage?.output ?? 0)
			: undefined;
	try {
		const id = await reserveStructuredSubagentId(request.session, {
			...request.identity,
			label: request.identity?.label ?? (request.invocationKind === "eval" ? "EvalAgent" : undefined),
		});
		if (policy.preparedSession === undefined) await refreshSkillsForAutoload(request.session, policy.agent);
		const baseOptions = buildExecutorOptions(request, policy, lease, id);
		baseOptions.onCleanupDeferred = completion => {
			deferredCleanup = completion;
		};
		if (releaseAgentHold) {
			baseOptions.onRelease = leaseHoldRelease(
				releaseAgentHold,
				artifactsRelease?.onRelease ?? temporaryHolds?.releaseAgent,
			);
			baseOptions.onReleaseAdopted = adoption.onAdopted;
		} else {
			baseOptions.onRelease = artifactsRelease?.onRelease;
		}
		baseOptions.planReference = await loadPlanReference(request, policy);
		let isolationContext: IsolationContext | null = null;
		if (policy.isIsolated) {
			try {
				isolationContext = await prepareIsolationContext(request.session.cwd);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new StructuredSubagentError(
					"isolation",
					`Isolated subagent execution could not be prepared: ${message}`,
					{ cause: error },
				);
			}
		}
		// An inline (`detached: false`) spawn keeps its parent's tool call open
		// until the child finishes: no message to the parent lands before then.
		const releaseHold =
			request.detached === false
				? (request.session.agentRegistry ?? AgentRegistry.global()).awaits.hold(
						baseOptions.parentAgentId ?? MAIN_AGENT_ID,
						[id],
						{ interruptible: false },
					)
				: undefined;
		let result: SingleResult;
		try {
			assertAcceptedModelAlias(policy.acceptedModelAlias, policy.agentName);
			if (!isolationContext) {
				result = await runSubprocess(baseOptions);
				onSubprocessResult?.(result);
			} else {
				baseOptions.deferIrcWakeRelease = release => {
					releaseIrcWakes = release;
				};
				result = await runIsolatedSubprocess({
					baseOptions,
					context: isolationContext,
					openWorkspace: openIsolatedWorkspace(request.session.settings),
					agentId: id,
					mergeMode: policy.mergeMode,
					artifactsDir: lease.artifactsDir,
					description: trimToUndefined(request.identity?.label),
					buildCommitMessage: makeIsolationCommitMessage(request.session),
					buildFailureResult: buildFailureResult(request, policy, id, Date.now()),
					onSubprocessResult,
				});
			}
		} finally {
			releaseHold?.();
		}
		settled = result;
		attachStructuredOutputMetadata(result, policy.schema);
		hasValidStructuredOutput = result.structuredOutput?.status === "valid";
		requiresRecoveryArtifacts =
			policy.isIsolated &&
			(result.exitCode !== 0 || result.error !== undefined || result.aborted === true) &&
			(result.patchPath !== undefined || result.branchName !== undefined || (result.nestedPatches?.length ?? 0) > 0);

		if (
			policy.isIsolated &&
			isolationContext &&
			policy.applyChanges &&
			result.exitCode === 0 &&
			!result.error &&
			!result.aborted
		) {
			const outcome = await mergeIsolatedChanges({
				result,
				repoRoot: isolationContext.repoRoot,
				mergeMode: policy.mergeMode,
			});
			mergeSummary = outcome.summary;
			changesApplied = outcome.changesApplied;
			if (outcome.changesApplied !== false) {
				const nestedPatchSummary = await applyEligibleNestedPatches({
					result,
					repoRoot: isolationContext.repoRoot,
					mergeMode: policy.mergeMode,
					changesApplied: outcome.changesApplied,
					mergedBranchForNestedPatches: outcome.mergedBranchForNestedPatches,
					commitMessage: makeIsolationCommitMessage(request.session)(),
				});
				mergeSummary += nestedPatchSummary;
				requiresRecoveryArtifacts ||=
					nestedPatchSummary.includes("<system-notification>") && (result.nestedPatches?.length ?? 0) > 0;
			}
		} else if (policy.isIsolated && isolationContext && result.exitCode === 0 && result.error && !result.aborted) {
			// The agent finished but the runner could not capture, persist, or
			// commit its changes. `result.error` names the recovery route (retained
			// workspace, rescued branch); it is the parent's only way to find it.
			mergeSummary = renderIsolationSummary({
				kind: "capture-error",
				error: result.error,
				branchName: result.branchName,
				rootPatchPath: result.hasRootChanges === false ? undefined : result.patchPath,
				nestedPatchPaths: result.nestedPatchPaths ?? [],
			});
		} else if (policy.isIsolated && isolationContext && !policy.applyChanges) {
			mergeSummary = describeCapturedChanges(result);
		}

		completedSuccessfully = result.exitCode === 0 && !result.error && !result.aborted;
		return {
			result,
			policy,
			mergeSummary,
			changesApplied,
			artifactsDir: lease.artifactsDir,
			temporaryArtifacts: lease.temporary,
		};
	} catch (error) {
		if (error instanceof StructuredSubagentError) throw error;
		// The failure message points the parent at the artifact, so it must
		// survive the cleanup below.
		retainSalvagedArtifact = settled?.outputPath !== undefined;
		throw new StructuredSubagentError(
			"execution",
			`Subagent execution failed: ${error instanceof Error ? error.message : String(error)}${settled ? describeSalvagedWork(settled) : ""}`,
			{ cause: error, result: settled },
		);
	} finally {
		// The merge and the nested-patch apply are over: a held peer message may
		// now wake a turn in the worktree.
		releaseIrcWakes?.();
		// An agent the lifecycle did not adopt with this run's hook lets go of the lease here, before the result does, so
		// a removal this run starts is one it waits for.
		if (!adoption.adopted) void temporaryHolds?.releaseAgent();
		// This run's end is done with its artifacts: a release of its seance
		// asked for before now removes them from here, and that removal is the
		// only one.
		const released = artifactsRelease?.end();
		if (released) {
			await released.catch(error => {
				logger.warn("Seance artifacts release failed", {
					artifactsDir: lease.artifactsDir,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		} else {
			// The cleanup the run left going on may still write here (a failed
			// isolated run's late release), so the artifacts go only after it.
			const lateCleanup = deferredCleanup;
			const cleanup = temporaryHolds?.releaseResult ?? cleanupArtifacts;
			const removeArtifacts = lateCleanup ? afterDeferredCleanup(lateCleanup, cleanup, lease.artifactsDir) : cleanup;
			const shouldRetainArtifacts =
				request.detached === true ||
				retainSalvagedArtifact ||
				((request.retainArtifacts || policy.preparedSession !== undefined) &&
					(completedSuccessfully || hasValidStructuredOutput)) ||
				(policy.isIsolated && (!policy.applyChanges || changesApplied === false || requiresRecoveryArtifacts));
			const shouldCleanup = lease.temporary && !shouldRetainArtifacts;
			if (shouldCleanup) {
				if (lateCleanup) {
					trackLateCleanup(removeArtifacts(), { resource: "artifacts", artifactsDir: lease.artifactsDir });
				} else {
					await removeArtifacts();
				}
			} else if (lease.temporary && request.onArtifactsRetained) {
				// Retained rather than cleaned up now: the caller (e.g. an async
				// job body) owns disposing it once the retained handle is no
				// longer needed, instead of it leaking for the process lifetime.
				request.onArtifactsRetained(removeArtifacts);
			} else if (temporaryHolds) {
				// Retained for the session the result went to, which reads it until it ends.
				releaseResultWithSession(request.session, removeArtifacts, { artifactsDir: lease.artifactsDir });
			}
		}
		// Only an adoption of this run's agent with its hook releases the agent's hold later; a release the hook already
		// ran makes this a no-op.
		if (releaseAgentHold && !adoption.adopted) releaseAgentHold();
	}
}

/** Build the recovery suffix used by adapters after an isolated failure. */
export async function buildStructuredSubagentRecoveryHint(result: SingleResult, artifactsDir: string): Promise<string> {
	return isolationRecoveryHint(result, artifactsDir);
}
