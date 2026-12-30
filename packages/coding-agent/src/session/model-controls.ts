import { type Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type {
	Model,
	ProviderSessionState,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import {
	Effort,
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	serviceTierFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
} from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { sendsConfigurationUpdates } from "@oh-my-pi/pi-ai/providers/openai-configuration-update";
import { wireModel } from "@oh-my-pi/pi-ai/providers/wire-model";
import { isFireworksFastModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { classifyDifficulty } from "../auto-thinking/classifier";
import type { ModelRegistry } from "../config/model-registry";
import {
	filterAvailableModelsByEnabledPatterns,
	getModelMatchPreferences,
	isSameServingRoute,
	type ResolvedModelRoleValue,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { getKnownRoleIds } from "../config/model-roles";
import { buildServiceTierByFamily } from "../config/service-tier";
import type { Settings } from "../config/settings";
import { containsMagicKeyword } from "@oh-my-pi/pi-tui/prompt/magic-keywords";
import type { MagicKeywordId } from "../modes/magic-keywords";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	type ConfiguredThinkingLevel,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import type { EditModeSetting } from "../edit/settings";
import type { AgentSessionEvent } from "./agent-session-events";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { resolveKimiApiFormat } from "./settings-stream-fn";

import {
	cfgDefaultThinkingLevel,
	cfgProvidersFireworksTier,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
} from "./settings";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";
import { noConversation } from "./provider-send";

/** Whether `model` takes effort per message, so changing it mid-conversation keeps the cached prefix. */
export function takesPerMessageEffort(model: Model): boolean {
	const { compat } = model;
	return compat !== undefined && "supportsPerMessageEffort" in compat && compat.supportsPerMessageEffort === true;
}

/**
 * Whether a change between two thinking levels other than off keeps the cached prefix of a request on `model`, read on
 * the model the request goes out as ({@link wireModel}) in the Kimi Code API format `kimiApiFormat` (a wrapper
 * transport's inner model, as Factory Droid's Responses route for its GPT models): Anthropic's per-message effort
 * ({@link takesPerMessageEffort}) and an OpenAI `configuration_update`, which only the Responses and Codex providers send
 * ({@link sendsConfigurationUpdates}), carry the new level after the newest content and keep the request's effort.
 * Every other API (Azure Responses among them) sends the level as the request's own effort, ahead of every cached
 * message.
 */
export function effortChangeKeepsPrefix(model: Model, kimiApiFormat: SimpleStreamOptions["kimiApiFormat"]): boolean {
	const wire = wireModel(model, { kimiApiFormat });
	return sendsConfigurationUpdates(wire) || takesPerMessageEffort(wire);
}

/**
 * Explicit thinking suffix of the first configured role that resolves to `model`
 * among `availableModels`; what a temporary picker applies when it selects that model.
 */
export function roleThinkingLevelForModel(
	settings: Settings,
	availableModels: Model[],
	model: Model,
): ConfiguredThinkingLevel | undefined {
	if (availableModels.length === 0) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	for (const role of getKnownRoleIds(settings)) {
		const roleValue = settings.getModelRole(role);
		if (!roleValue) continue;
		const resolved = resolveModelRoleValue(roleValue, availableModels, { settings, matchPreferences });
		if (!resolved.explicitThinkingLevel || resolved.thinkingLevel === undefined || !resolved.model) continue;
		if (modelsAreEqual(resolved.model, model)) return resolved.thinkingLevel;
	}
	return undefined;
}

/**
 * Role-model cycle in `roleOrder` for a session running `currentModel` whose
 * newest recorded model change used `lastRole`; see {@link ModelControls.getRoleModelCycle}.
 */
export function resolveRoleModelCycle(
	settings: Settings,
	availableModels: Model[],
	currentModel: Model | undefined,
	lastRole: string | undefined,
	roleOrder: readonly string[],
): RoleModelCycle | undefined {
	if (availableModels.length === 0 || !currentModel) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	const models: ResolvedRoleModel[] = [];
	for (const role of roleOrder) {
		const roleModelStr =
			role === "default"
				? (settings.getModelRole("default") ?? `${currentModel.provider}/${currentModel.id}`)
				: settings.getModelRole(role);
		if (!roleModelStr) continue;
		const resolved = resolveModelRoleValue(roleModelStr, availableModels, { settings, matchPreferences });
		if (!resolved.model) continue;
		models.push({
			role,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			explicitThinkingLevel: resolved.explicitThinkingLevel,
		});
	}
	if (models.length === 0) return undefined;

	// Trust the recorded role only while its resolved model still IS the
	// active model. A model switch through another surface (alt+m, retry
	// fallback, /model) or a role re-configuration leaves the recorded role
	// pointing at a model the session no longer runs; cycling from that
	// stale slot lands on the wrong neighbor and reads as a skipped entry.
	let currentIndex = lastRole ? models.findIndex(entry => entry.role === lastRole) : -1;
	if (currentIndex !== -1 && !modelsAreEqual(models[currentIndex].model, currentModel)) currentIndex = -1;
	if (currentIndex === -1) currentIndex = models.findIndex(entry => modelsAreEqual(entry.model, currentModel));
	if (currentIndex === -1) currentIndex = 0;
	return { models, currentIndex };
}

/**
 * Effective wire service tier for a request to `model` under the per-family
 * `tiers`. Fireworks models take the Priority serving path only when the
 * Providers › Fireworks Tier setting is `"priority"` (and never for `-fast`
 * variants, whose Fast serving path is mutually exclusive with Priority).
 */
export function serviceTierForModel(
	settings: Settings,
	model: Model,
	tiers: ServiceTierByFamily,
): ServiceTier | undefined {
	if (model.provider === "fireworks") {
		return cfgProvidersFireworksTier.get(settings) === "priority" && !isFireworksFastModelId(model.id)
			? "priority"
			: undefined;
	}
	return resolveModelServiceTier(tiers, model);
}

/** Snapshot of the active thinking configuration for rolling back a withdrawn queued batch. */
export interface ThinkingStateSnapshot {
	thinkingLevel: ThinkingLevel | undefined;
	autoThinking: boolean;
	autoResolvedLevel: Effort | undefined;
	autoBaseLevel: Effort | undefined;
	autoBaseLevelReleased: boolean;
}

/** The whole thinking state a switch or a withdrawal restores ({@link ModelControls.captureThinkingSnapshot}). */
export interface ThinkingSnapshot {
	level: ThinkingLevel | undefined;
	auto: boolean;
	resolved: Effort | undefined;
	baseLevel: Effort | undefined;
	baseLevelReleased: boolean;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface ModelControlsHost {
	agent: Agent;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionManager: SessionManager;
	providerSessionState: Map<string, ProviderSessionState>;
	model(): Model | undefined;
	sessionId(): string;
	promptGeneration(): number;
	resolveActiveEditMode(): EditModeSetting;
	/** Rebuilds the model-dependent system prompt after a switch from `previousModel`, the model the requests went to. */
	syncAfterModelChange(
		previousEditMode: EditModeSetting,
		previousModel: Model | undefined,
		options?: { isCurrent?: () => boolean },
	): Promise<void>;
	/**
	 * Runs a model switch, from the agent's switch to the new model through its {@link syncAfterModelChange}, as one
	 * step that main requests wait for: one sent between the two would go out on the new model with the old prompt.
	 */
	trackModelSwitch<T>(modelSwitch: () => Promise<T>): Promise<T>;
	/** The revision of the latest published model selection: each publish moves it. */
	selectionRevision(): number;
	/**
	 * The session's one commit of a model selection ({@link ModelSelectionCommit}). It reads the history the served
	 * route and the installed context need first. Then, in one synchronous step, it checks that the selection is still
	 * current and writes the requested model, the route that serves it, and everything `commit.publish` writes. It
	 * returns the selection's revision, or undefined when the selection was no longer current and wrote nothing.
	 */
	commitModelSelection(commit: ModelSelectionCommit): Promise<number | undefined>;
	/**
	 * Applies the session's effort to the agent at the effort the serving route runs at under it (the requested
	 * model's route at `level`, a fallback route at its chain entry's effort, else `level` fitted to it).
	 */
	applyThinkingLevel(level: ThinkingLevel | undefined): void;
	clearInheritedProviderPromptCacheKey(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
}

/**
 * Where a selection's transcript records go: the model record and the effort record of every selection
 * {@link ModelControls} makes. A required constructor argument, so every host names its record path in a typed value
 * (a host fake cast to {@link ModelControlsHost} still has to give one). {@link RECORD_AT_ONCE} writes each record when
 * it is made: right for a host that only owns a transcript.
 */
export interface SelectionRecorder {
	/**
	 * Writes a selection's transcript record (`write`). A session that runs a switch holds the record while the switch
	 * holds another transcript, and writes it to the journal it holds once the switch settles.
	 */
	recordSelection(write: () => void, kind: "model" | "effort"): void;
}

/** The {@link SelectionRecorder} of a host that only owns a transcript: each record is written when it is made. */
export const RECORD_AT_ONCE: SelectionRecorder = { recordSelection: write => write() };

/**
 * One model selection, as {@link ModelControlsHost.commitModelSelection} publishes it. Everything the selection writes
 * (the requested model, its route, its transcript record, the role setting and global default it persists, its effort)
 * is written in one synchronous step, and only while the selection is still current. So an older selection never
 * writes over a newer one, whatever each awaits.
 */
export interface ModelSelectionCommit {
	model: Model;
	/** A person's or an extension's choice ends a prewalk handoff; an automatic one (prewalk, recovery) does not. */
	selection?: "explicit" | "automatic";
	/**
	 * The selection revision ({@link ModelControlsHost.selectionRevision}) read in the same step as what the selection
	 * was decided from: the model a cycle steps from, the roles a role cycle reads, the moment a switch opens its
	 * selection window (before it reads the target's selectors), the moment an automatic choice was made, before it
	 * reads anything the choice rests on. The commit publishes only while no other selection has published since.
	 * Undefined for a choice decided from nothing the session holds (a model that a person or an extension names): it
	 * is current until it publishes, and the later publish is the later choice.
	 */
	basis?: number;
	/** The caller's own currency, asked after every await and again in the publish step. */
	isCurrent?: () => boolean;
	/** Runs once the requested model is written, before any `model_changed` subscriber hears of it. */
	onModelSelected?: () => void;
	/**
	 * The rest of the selection, written in the publish step after the model: its transcript record (through
	 * {@link SelectionRecorder.recordSelection}), the role setting and global default it persists, and its effort.
	 */
	publish?: () => void;
}

/** An input's effort, selected against the model and effort selection current at preparation. */
export interface InputThinkingCandidate {
	model: Model;
	selection: number;
	resolution: number;
	effort: Effort;
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	readonly #recorder: SelectionRecorder;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	#thinkingLevel: ThinkingLevel | undefined;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort` cap); recovery paths re-clamp to it. */
	readonly #thinkingLevelCeiling: Effort | undefined;
	#autoThinking = false;
	#autoResolvedLevel: Effort | undefined;
	/**
	 * The level the last ordinary user turn on `auto` resolved. A later turn falls back to it when its classification
	 * fails, and keeps it unclassified where a level change rewrites the cached prefix ({@link applyAutoThinkingLevel})
	 * until a cut (a compaction, or `/clear`) releases it. An `ultrathink` turn leaves it as it is; a level or model
	 * change clears it.
	 */
	#autoBaseLevel: Effort | undefined;
	/** A cut (a compaction) came after {@link #autoBaseLevel} was resolved: the next user turn classifies again. */
	#autoBaseLevelReleased = false;
	/**
	 * The level the current user turn's classification resolved, kept as {@link #autoBaseLevel} once the turn is sent
	 * ({@link commitAutoThinkingLevel}): a turn canceled before it is sent leaves the kept level as it was.
	 */
	#pendingAutoBaseLevel: Effort | undefined;
	// Reapplying a selection supersedes a prepared input even when its effective level stays the same.
	#thinkingSelection = 0;
	#thinkingResolution = 0;
	#serviceTierByFamily: ServiceTierByFamily;

	constructor(
		host: ModelControlsHost,
		recorder: SelectionRecorder,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelCeiling?: Effort;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#recorder = recorder;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
		if (options.thinkingLevel === AUTO_THINKING) {
			// Keep auto pending until the first turn while exposing a valid wire effort.
			this.#autoThinking = true;
			this.#thinkingLevel = clampThinkingLevelToCeiling(
				this.#model,
				resolveProvisionalAutoLevel(this.#model),
				this.#thinkingLevelCeiling,
			);
		} else {
			this.#thinkingLevel = clampThinkingLevelToCeiling(
				this.#model,
				options.thinkingLevel,
				this.#thinkingLevelCeiling,
			);
		}
		this.#host.applyThinkingLevel(this.#thinkingLevel);
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#thinkingLevel;
	}

	/** Hard per-session effort ceiling every thinking-level change is clamped to. */
	get thinkingLevelCeiling(): Effort | undefined {
		return this.#thinkingLevelCeiling;
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#thinkingLevel;
	}

	/** Whether per-turn automatic thinking classification is enabled. */
	get isAutoThinking(): boolean {
		return this.#autoThinking;
	}

	/** Last concrete effort selected by automatic classification. */
	get autoResolvedThinkingLevel(): Effort | undefined {
		return this.#autoResolvedLevel;
	}

	/** Models explicitly scoped to the session's cycle command, minus currently disabled providers. */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		const disabledProviders = cfgDisabledProviders.get(this.#host.settings);
		if (disabledProviders.length === 0) return this.#scopedModels;
		return this.#scopedModels.filter(scoped => !disabledProviders.includes(scoped.model.provider));
	}

	/**
	 * Replace the Ctrl+P cycle scope. Startup resolves the scope before background
	 * provider discovery runs; the CLI re-pushes the fuller list here once discovery
	 * completes so a newly-discovered `enabledModels` model joins the cycle and the
	 * scoped `/models` picker (issue #9220).
	 */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#scopedModels = scopedModels;
	}

	/** Live per-provider-family service-tier selection. */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#serviceTierByFamily;
	}

	/** Restores thinking state from a transcript without persisting a new entry. */
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined): void {
		this.#thinkingSelection++;
		this.#autoThinking = level === AUTO_THINKING;
		this.#autoResolvedLevel = undefined;
		this.#autoBaseLevel = undefined;
		this.#autoBaseLevelReleased = false;
		this.#pendingAutoBaseLevel = undefined;
		this.#thinkingLevel =
			level === AUTO_THINKING
				? clampThinkingLevelToCeiling(
						this.#model,
						resolveProvisionalAutoLevel(this.#model),
						this.#thinkingLevelCeiling,
					)
				: this.#resolvePinnedThinkingLevel(level);
		this.#host.applyThinkingLevel(this.#thinkingLevel);
	}

	/** Captures an exact thinking snapshot before a session switch so rollback restores it whole. */
	captureThinkingSnapshot(): ThinkingSnapshot {
		return {
			level: this.#thinkingLevel,
			auto: this.#autoThinking,
			resolved: this.#autoResolvedLevel,
			baseLevel: this.#autoBaseLevel,
			baseLevelReleased: this.#autoBaseLevelReleased,
		};
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(snapshot: ThinkingSnapshot): void {
		this.#thinkingSelection++;
		this.#thinkingLevel = snapshot.level;
		this.#autoThinking = snapshot.auto;
		this.#autoResolvedLevel = snapshot.resolved;
		this.#autoBaseLevel = snapshot.baseLevel;
		this.#autoBaseLevelReleased = snapshot.baseLevelReleased;
		this.#host.applyThinkingLevel(snapshot.level);
	}
	/** Restores service tiers without persisting a duplicate transcript entry. */
	restoreServiceTiers(tiers: ServiceTierByFamily): void {
		this.#serviceTierByFamily = tiers;
	}
	resolveRoleModel(role: string): Model | undefined {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model)
			.model;
	}

	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model);
	}

	resolveTemporaryModelThinkingLevel(model: Model): ConfiguredThinkingLevel | undefined {
		return roleThinkingLevelForModel(this.#host.settings, this.#host.modelRegistry.getAvailable(), model);
	}

	/**
	 * Selects `model` for `role` through the session's one commit ({@link ModelControlsHost.commitModelSelection}). The
	 * transcript record, the role setting `persist` writes, the model's effort, and the caller's own `effort` and
	 * `publish` are written in the step that publishes the model, and only while the selection is current. `basis` is
	 * the selection revision the caller decided at (a role cycle's read). `isCurrent` is asked after every await.
	 * Returns `{ switched: false }` when the selection was no longer current and wrote nothing.
	 */
	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
			isCurrent?: () => boolean;
			basis?: number;
			/** The effort the caller chooses with the model, applied after the model's own. */
			effort?: ConfiguredThinkingLevel;
			/** Whether `effort` also becomes the global default effort. */
			persistEffort?: boolean;
			/** The caller's own writes that belong to this selection, such as a project role setting. */
			publish?: () => void;
		},
	): Promise<{ switched: boolean }> {
		const previousEditMode = this.#host.resolveActiveEditMode();
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);
		if (options?.isCurrent?.() === false) return { switched: false };

		// A person's choice writes the requested model; it clears no cooldown, which other sessions share.
		const switched = await this.#host.trackModelSwitch(() =>
			this.#commitAndSync(previousEditMode, {
				model: targetModel,
				basis: options?.basis,
				isCurrent: options?.isCurrent,
				publish: () => {
					this.#recordModel(targetModel, role);
					if (options?.persist) {
						this.#host.settings.setModelRole(
							role,
							formatRoleModelValue(
								this.#host.settings,
								this.#host.modelRegistry,
								role,
								targetModel,
								options.selector,
								options.thinkingLevel,
							),
						);
					}
					this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);
					// Re-apply thinking for the newly selected model. Prefer the model's
					// configured defaultLevel; otherwise preserve the current level (or auto).
					this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
					if (options?.effort !== undefined) this.setThinkingLevel(options.effort, options.persistEffort);
					options?.publish?.();
				},
			}),
		);
		return { switched };
	}

	/**
	 * Commits `commit`. While it stays the latest selection, this then rebuilds the model-dependent view from the route
	 * that the requests went to before it. Returns true when the selection was made.
	 */
	async #commitAndSync(previousEditMode: EditModeSetting, commit: ModelSelectionCommit): Promise<boolean> {
		// The route the requests went to (the agent's model), not the requested model `#model` names.
		const previousModel = this.#host.agent.state.model;
		const revision = await this.#host.commitModelSelection(commit);
		if (revision === undefined) return false;
		const latest = () => this.#host.selectionRevision() === revision && commit.isCurrent?.() !== false;
		if (latest()) await this.#host.syncAfterModelChange(previousEditMode, previousModel, { isCurrent: latest });
		return true;
	}

	/** The transcript record of a model selection, written with it ({@link SelectionRecorder.recordSelection}). */
	#recordModel(model: Model, role?: string): void {
		this.#recorder.recordSelection(
			() => this.#host.sessionManager.appendModelChange(`${model.provider}/${model.id}`, role),
			"model",
		);
	}

	/**
	 * Set model temporarily (for this session only).
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs), saves to session
	 * log but NOT to settings. `restore` restores `thinkingLevel` as the selector it is (auto, or an inherited effort)
	 * in the step that publishes the model. Returns whether the selection was made: false when a selection that
	 * published since its basis is the later choice, and this one wrote nothing.
	 * @throws Error if no API key available for the model
	 */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: {
			ephemeral?: boolean;
			prewalk?: boolean;
			restore?: boolean;
			/**
			 * The selection revision the caller decided at ({@link ModelSelectionCommit.basis}), read before anything the
			 * choice rests on (a context promotion's credential read). An automatic choice without one is decided here.
			 */
			basis?: number;
		},
		selection: "explicit" | "automatic" = "explicit",
	): Promise<boolean> {
		// An automatic choice (prewalk, a recovery, a context promotion) yields to a selection that publishes before it
		// does.
		const basis = options?.basis ?? (selection === "automatic" ? this.#host.selectionRevision() : undefined);
		const previousEditMode = this.#host.resolveActiveEditMode();
		const targetModel = await this.prepareTemporaryModel(model);
		return this.setPreparedTemporaryModel(
			targetModel,
			thinkingLevel,
			{ ...options, basis },
			selection,
			previousEditMode,
		);
	}

	/** Use the same auth availability and metadata preparation before committing a temporary choice. */
	async prepareTemporaryModel(model: Model): Promise<Model> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		return this.#host.modelRegistry.refreshSelectedModelMetadata(model);
	}

	async setPreparedTemporaryModel(
		targetModel: Model,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		options?: {
			ephemeral?: boolean;
			prewalk?: boolean;
			restore?: boolean;
			selectionIsCurrent?: () => boolean;
			onModelSelected?: () => void;
			onModelRecorded?: () => void;
			/** The selection revision the choice was decided at ({@link ModelSelectionCommit.basis}). */
			basis?: number;
		},
		selection: "explicit" | "automatic" = "explicit",
		previousEditMode = this.#host.resolveActiveEditMode(),
	): Promise<boolean> {
		return this.#host.trackModelSwitch(() =>
			this.#commitAndSync(previousEditMode, {
				model: targetModel,
				selection,
				basis: options?.basis,
				isCurrent: options?.selectionIsCurrent,
				onModelSelected: options?.onModelSelected,
				publish: () => {
					// Recorded with `onModelRecorded`: a withdrawal that undoes this choice then records the model it
					// restores after it.
					this.#recordModel(
						targetModel,
						options?.prewalk
							? PREWALK_MODEL_CHANGE_ROLE
							: options?.ephemeral
								? EPHEMERAL_MODEL_CHANGE_ROLE
								: "temporary",
					);
					options?.onModelRecorded?.();
					this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);
					// Apply explicit thinking level if given; otherwise prefer the model's
					// configured defaultLevel; otherwise re-clamp the current level (or auto).
					if (thinkingLevel !== undefined) {
						this.setThinkingLevel(thinkingLevel);
					} else {
						this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
					}
					if (options?.restore) this.restoreThinkingLevel(thinkingLevel);
				},
			}),
		);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this.scopedModels.length > 0) {
			return this.#cycleScopedModel(direction);
		}
		return this.#cycleAvailableModel(direction);
	}

	/**
	 * Resolve the configured role models in the given order plus the index of
	 * the currently active one. Roles that have no configured model, or whose
	 * configured model is not currently available, are skipped. The `default`
	 * role falls back to the active model when no explicit assignment exists.
	 *
	 * Returns `undefined` only when there is no current model or no available
	 * models at all; an empty `models` array is never returned (callers should
	 * still guard on `models.length`).
	 */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0 || !this.#model) return undefined;
		return resolveRoleModelCycle(
			this.#host.settings,
			availableModels,
			this.#model,
			this.#host.sessionManager.getLastModelChangeRole(),
			roleOrder,
		);
	}

	/**
	 * Apply a resolved role model as the active model without changing global
	 * settings. Shared with role cycling and the plan-approval model slider.
	 */
	async applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		await this.#applyRoleModel(entry);
	}

	/**
	 * {@link applyRoleModel}, with the role's explicit effort written in the step that publishes the model. `basis` is
	 * the selection revision a role cycle read the roles at. Returns whether the selection was made.
	 */
	async #applyRoleModel(entry: ResolvedRoleModel, basis?: number): Promise<boolean> {
		const { switched } = await this.setModel(entry.model, entry.role, {
			basis,
			effort: entry.explicitThinkingLevel ? entry.thinkingLevel : undefined,
		});
		return switched;
	}

	/**
	 * Cycle through configured role models in a fixed order.
	 * Skips missing roles and changes only the active session model.
	 * @param roleOrder - Order of roles to cycle through (e.g., ["slow", "default", "smol"])
	 * @param direction - "forward" (default) or "backward"
	 */
	async cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		// The cycle steps from the roles and the model current now: it yields to a selection that publishes first.
		const basis = this.#host.selectionRevision();
		const cycle = this.getRoleModelCycle(roleOrder);
		if (!cycle || cycle.models.length <= 1) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next = cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length];

		if (!(await this.#applyRoleModel(next, basis))) return undefined;

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
	}

	async #getScopedModelsWithApiKey(): Promise<Array<{ model: Model; thinkingLevel?: ThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model; thinkingLevel?: ThinkingLevel }> = [];

		for (const scoped of this.scopedModels) {
			const provider = scoped.model.provider;
			let apiKey: string | undefined;
			if (apiKeysByProvider.has(provider)) {
				apiKey = apiKeysByProvider.get(provider);
			} else {
				apiKey = await this.#host.modelRegistry.getApiKeyForProvider(provider, this.#host.sessionId());
				apiKeysByProvider.set(provider, apiKey);
			}

			if (apiKey) {
				result.push(scoped);
			}
		}

		return result;
	}

	async #cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const previousEditMode = this.#host.resolveActiveEditMode();
		const scopedModels = await this.#getScopedModelsWithApiKey();
		if (scopedModels.length <= 1) return undefined;

		// The cycle steps from the model current now: it yields to a selection that publishes before it does.
		const basis = this.#host.selectionRevision();
		const currentModel = this.#model;
		let currentIndex = scopedModels.findIndex(sm => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];

		const switched = await this.#host.trackModelSwitch(() =>
			this.#commitAndSync(previousEditMode, {
				model: next.model,
				basis,
				publish: () => {
					this.#recordModel(next.model);
					this.#host.settings.getStorage()?.recordModelUsage(`${next.model.provider}/${next.model.id}`);
					// Apply the scoped model's configured thinking level, preserving auto.
					this.setThinkingLevel(this.#autoThinking ? AUTO_THINKING : next.thinkingLevel);
				},
			}),
		);
		if (!switched) return undefined;

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	async #cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const previousEditMode = this.#host.resolveActiveEditMode();
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		// The cycle steps from the model current now: it yields to a selection that publishes before it does.
		const basis = this.#host.selectionRevision();
		const currentModel = this.#model;
		let currentIndex = availableModels.findIndex(m => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const apiKey = await this.#host.modelRegistry.getApiKey(nextModel, this.#host.sessionId());
		if (!apiKey) {
			throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		}

		const switched = await this.#host.trackModelSwitch(() =>
			this.#commitAndSync(previousEditMode, {
				model: nextModel,
				basis,
				publish: () => {
					this.#recordModel(nextModel);
					this.#host.settings.getStorage()?.recordModelUsage(`${nextModel.provider}/${nextModel.id}`);
					// Re-apply the current thinking level (or auto) for the newly selected model
					this.#reapplyThinkingLevel();
				},
			}),
		);
		if (!switched) return undefined;

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	/**
	 * Get all available models with valid API keys, filtered by `enabledModels` when configured.
	 * See {@link filterAvailableModelsByEnabledPatterns} for supported pattern forms and limitations.
	 */
	getAvailableModels(): Model[] {
		const all = this.#host.modelRegistry.getAvailable();
		const patterns = cfgEnabledModels.get(this.#host.settings);
		if (!patterns || patterns.length === 0) return all;
		return filterAvailableModelsByEnabledPatterns(all, patterns, this.#host.settings);
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	#resolvePinnedThinkingLevel(level: ThinkingLevel | undefined) {
		return resolveThinkingLevelForModel(
			this.#model,
			clampThinkingLevelToCeiling(this.#model, level, this.#thinkingLevelCeiling),
		);
	}

	/**
	 * Set the thinking level. `auto` enables per-turn classification. Entering
	 * auto writes its provisional level plus `configured: "auto"` immediately,
	 * giving external readers an authoritative selection receipt before the next
	 * user turn. Later classifications persist only changed concrete resolutions.
	 */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		this.#thinkingSelection++;
		if (level === AUTO_THINKING) {
			const provisional = clampThinkingLevelToCeiling(
				this.#model,
				resolveProvisionalAutoLevel(this.#model),
				this.#thinkingLevelCeiling,
			);
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			this.#autoThinking = true;
			this.#autoResolvedLevel = undefined;
			this.#autoBaseLevel = undefined;
			this.#autoBaseLevelReleased = false;
			this.#pendingAutoBaseLevel = undefined;
			this.#thinkingLevel = provisional;
			if (!wasAuto) {
				this.#host.clearInheritedProviderPromptCacheKey();
			}
			this.#host.applyThinkingLevel(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			if (isChanging) {
				this.#recorder.recordSelection(
					() => this.#host.sessionManager.appendThinkingLevelChange(provisional, AUTO_THINKING),
					"effort",
				);
				this.#host.emit({ type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING });
			}
			return;
		}

		const wasAuto = this.#autoThinking;
		this.#autoThinking = false;
		this.#autoResolvedLevel = undefined;
		this.#autoBaseLevel = undefined;
		this.#autoBaseLevelReleased = false;
		this.#pendingAutoBaseLevel = undefined;
		const effectiveLevel = this.#resolvePinnedThinkingLevel(level);
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;

		this.#thinkingLevel = effectiveLevel;
		this.#host.applyThinkingLevel(effectiveLevel);

		if (isChanging) {
			this.#host.clearInheritedProviderPromptCacheKey();
			this.#recorder.recordSelection(
				() => this.#host.sessionManager.appendThinkingLevelChange(effectiveLevel, effectiveLevel),
				"effort",
			);
			if (persist && effectiveLevel !== undefined && effectiveLevel !== ThinkingLevel.Off) {
				cfgDefaultThinkingLevel.set(this.#host.settings, effectiveLevel);
			}
			this.#host.emit({ type: "thinking_level_changed", thinkingLevel: effectiveLevel });
		}
	}

	/**
	 * Re-apply the active thinking selection after a model change. Preserves `auto`
	 * (re-clamping the provisional level to the new model); otherwise re-applies the
	 * preferred default or the current effective level.
	 */
	#reapplyThinkingLevel(preferredDefault?: ThinkingLevel): void {
		this.setThinkingLevel(
			this.#autoThinking
				? AUTO_THINKING
				: automaticThinkingLevel(this.#model, preferredDefault ?? this.#thinkingLevel),
		);
	}

	/** All selectable effort selectors for the active model, in cycle order. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		if (!this.#model?.reasoning) return [];
		const efforts = this.getAvailableThinkingLevels();
		const ceiling = this.#thinkingLevelCeiling;
		const selectable =
			ceiling === undefined
				? efforts
				: efforts.filter(level => THINKING_EFFORTS.indexOf(level) <= THINKING_EFFORTS.indexOf(ceiling));
		// Auto never opts an unverified model into thinking; only a concrete pick does.
		if (this.#model.thinking?.unverified) return [ThinkingLevel.Off, ...selectable];
		return [ThinkingLevel.Off, AUTO_THINKING, ...selectable];
	}

	/**
	 * Cycle to next thinking level: off → auto → minimal..max → off.
	 * @returns New selector, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const levels = this.getAvailableEffortSelectors();
		if (levels.length === 0) return undefined;
		const configured = this.configuredThinkingLevel();
		const currentLevel = configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured;
		const currentIndex = currentLevel ? levels.indexOf(currentLevel) : -1;
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];
		if (!nextLevel) return undefined;

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	/** Timeout (ms) for per-turn auto-thinking classification before falling back. */
	static readonly #AUTO_THINKING_TIMEOUT_MS = 4000;

	/**
	 * Classify the current user turn and set the effective thinking level for it.
	 * `solutionSpace` is a delegator's open-endedness description (task-spawned turns
	 * only); when non-blank it is classified instead of `promptText`.
	 * Bounded by a timeout + abort; on failure it preserves the last classified
	 * level, or uses the provisional concrete level before the first resolution.
	 * Where a change of level rewrites the cached prefix ({@link effortChangeKeepsPrefix}),
	 * the level the last ordinary turn resolved since the last cut or level or model
	 * change stays and the turn is not classified. `ultrathink` raises the level for
	 * its own turn only: the next ordinary turn goes back to that level.
	 * Never throws into the turn, and never clears `#autoThinking`.
	 */
	async applyAutoThinkingLevel(promptText: string, generation: number, solutionSpace?: string): Promise<void> {
		const model = this.#model;
		if (!model?.reasoning || model.thinking?.unverified) return;
		// Models with reasoning but no controllable effort surface (devin-agent
		// Cascade routes effort via sibling model ids, not a wire param) have
		// nothing to pick — skip classification rather than discard its result.
		if (getSupportedEfforts(model).length === 0) return;

		const ultrathink = this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink");
		let resolved: Effort | undefined;
		if (ultrathink) {
			// The user explicitly asked for maximum thinking; bypass the classifier
			// (and the `providers.autoThinkingMaxEffort` ceiling) and jump straight
			// to the highest supported level for this model.
			resolved = clampAutoThinkingEffort(model, Effort.Max);
		} else if (
			this.#autoBaseLevel !== undefined &&
			!this.#autoBaseLevelReleased &&
			!effortChangeKeepsPrefix(model, resolveKimiApiFormat(this.#host.settings))
		) {
			// The level goes out as the request's own effort, ahead of every cached message: another level would write
			// the whole conversation to the cache again with no new content before it.
			resolved = this.#autoBaseLevel;
		} else {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), ModelControls.#AUTO_THINKING_TIMEOUT_MS);
			const usageOwner = {
				sessionId: this.#host.sessionManager.getSessionId(),
				parentId: this.#host.sessionManager.getLeafId(),
			};
			try {
				resolved = await classifyDifficulty(
					{ request: promptText, solutionSpace },
					{
						settings: this.#host.settings,
						registry: this.#host.modelRegistry,
						model,
						sessionId: this.#host.sessionId(),
						signal: controller.signal,
						// The prompt being sent, before it joins the conversation; no history.
						ticket: noConversation("auto-thinking"),
						metadataResolver: provider => this.#host.agent.metadataForProvider(provider),
						onUsage: usage => {
							const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
							if (entryId) usageOwner.parentId = entryId;
						},
						telemetry: this.#host.agent.telemetry,
					},
				);
			} catch (error) {
				logger.debug("auto-thinking: classification failed; using fallback level", {
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				clearTimeout(timer);
			}
		}

		// Drop the result if the turn was aborted or superseded while classifying.
		if (this.#host.promptGeneration() !== generation || !this.#autoThinking) return;

		const effort = clampThinkingLevelToCeiling(
			model,
			resolved ?? this.#autoBaseLevel ?? resolveProvisionalAutoLevel(model),
			this.#thinkingLevelCeiling,
		);
		if (effort === undefined) return;
		// The ordinary level an `ultrathink` turn leaves for the next one; a failed classification resolved none. It is
		// kept once this turn's run starts, so a turn canceled before it is sent fixes no level for the next one.
		this.#pendingAutoBaseLevel = !ultrathink && resolved !== undefined ? effort : undefined;
		this.#resolveAutoThinkingLevel(effort);
	}

	/**
	 * The user turn whose classification {@link applyAutoThinkingLevel} ran is being sent: keep the level it resolved
	 * for the turns after it.
	 */
	commitAutoThinkingLevel(): void {
		const pending = this.#pendingAutoBaseLevel;
		this.#pendingAutoBaseLevel = undefined;
		if (pending === undefined || !this.#autoThinking) return;
		this.#autoBaseLevel = pending;
		this.#autoBaseLevelReleased = false;
	}

	/**
	 * A cut (a compaction, or `/clear`) rewrote the cached conversation: the next user turn on `auto` classifies its
	 * level again, also where the level it resolved stays ({@link applyAutoThinkingLevel}).
	 */
	releaseAutoThinkingLevel(): void {
		this.#autoBaseLevelReleased = true;
	}

	/**
	 * Apply a `chillax` keyword in `promptText`: drop effort to the model's
	 * lowest supported level from the next request on. Only models that take
	 * per-message effort qualify — they switch effort between steps without
	 * rewriting the cached prefix, so a steer relaxes the running turn. In auto
	 * mode the floor is this turn's resolution (later prompts reclassify); a
	 * pinned level is re-pinned lower, never raised, and off stays off.
	 * With `stage`, the caller keeps the floor until its request starts.
	 * @returns Whether the keyword applied, so auto classification must not run for the turn.
	 */
	applyChillax(
		promptText: string,
		stage?: (candidate: InputThinkingCandidate) => void,
		previous?: InputThinkingCandidate,
	): boolean {
		if (!this.#host.magicKeywordEnabled("chillax") || !containsMagicKeyword(promptText, "chillax")) return false;
		const model = this.#model;
		if (!model?.reasoning || model.thinking?.unverified || !takesPerMessageEffort(model)) return false;
		// A redelivery can refresh an automatic resolution, not a different selection or route (another API of the
		// model is another route: per-message effort follows the API).
		if (previous && (previous.selection !== this.#thinkingSelection || !isSameServingRoute(model, previous.model))) {
			return false;
		}
		const floor = getSupportedEfforts(model)[0];
		if (floor === undefined) return false;
		if (stage) {
			stage({ model, selection: this.#thinkingSelection, resolution: this.#thinkingResolution, effort: floor });
		} else if (this.#autoThinking) this.#resolveAutoThinkingLevel(floor);
		else if (this.#shouldLowerPinnedEffort(floor)) this.setThinkingLevel(floor);
		return true;
	}

	#shouldLowerPinnedEffort(floor: Effort): boolean {
		const current = toReasoningEffort(this.#thinkingLevel);
		return current !== undefined && THINKING_EFFORTS.indexOf(floor) < THINKING_EFFORTS.indexOf(current);
	}

	/** Apply the owning input's effort only if its selection and route ({@link isSameServingRoute}) are still current. */
	applyInputThinking(candidate: InputThinkingCandidate, requestModel: Model): boolean {
		if (
			candidate.selection !== this.#thinkingSelection ||
			candidate.resolution !== this.#thinkingResolution ||
			!this.#model ||
			!isSameServingRoute(this.#model, candidate.model) ||
			!isSameServingRoute(requestModel, candidate.model)
		) {
			return false;
		}

		const { effort } = candidate;
		if (this.#autoThinking) this.#resolveAutoThinkingLevel(effort);
		else if (this.#shouldLowerPinnedEffort(effort)) this.setThinkingLevel(effort);
		else return false;
		return true;
	}

	/** Captures the active thinking configuration so a withdrawn queued-batch commit can roll back `applyChillax`. */
	snapshotThinkingState(): ThinkingStateSnapshot {
		return {
			thinkingLevel: this.#thinkingLevel,
			autoThinking: this.#autoThinking,
			autoResolvedLevel: this.#autoResolvedLevel,
			autoBaseLevel: this.#autoBaseLevel,
			autoBaseLevelReleased: this.#autoBaseLevelReleased,
		};
	}

	/**
	 * Restores thinking state captured by {@link snapshotThinkingState}, fitted to the current model and the effort
	 * ceiling as {@link setThinkingLevel} fits a level: a rollback that kept a model the user picked meanwhile lands
	 * the snapshot on a model it was not taken on.
	 */
	restoreThinkingState(snapshot: ThinkingStateSnapshot): void {
		const model = this.#model;
		const ceiling = this.#thinkingLevelCeiling;
		let thinkingLevel: ThinkingLevel | undefined;
		if (snapshot.autoThinking && snapshot.autoResolvedLevel === undefined) {
			// Auto that no classification resolved yet thinks at the model's provisional level.
			thinkingLevel = clampThinkingLevelToCeiling(model, resolveProvisionalAutoLevel(model), ceiling);
		} else {
			const resolved = resolveThinkingLevelForModel(
				model,
				clampThinkingLevelToCeiling(model, snapshot.thinkingLevel, ceiling),
			);
			thinkingLevel =
				resolved === ThinkingLevel.Off ? resolved : clampThinkingLevelToCeiling(model, resolved, ceiling);
		}
		const autoResolvedLevel = snapshot.autoResolvedLevel === undefined ? undefined : toReasoningEffort(thinkingLevel);
		const changed =
			this.#thinkingLevel !== thinkingLevel ||
			this.#autoThinking !== snapshot.autoThinking ||
			this.#autoResolvedLevel !== autoResolvedLevel;
		this.#thinkingSelection++;
		this.#thinkingLevel = thinkingLevel;
		this.#autoThinking = snapshot.autoThinking;
		this.#autoResolvedLevel = autoResolvedLevel;
		this.#autoBaseLevel = snapshot.autoBaseLevel;
		this.#autoBaseLevelReleased = snapshot.autoBaseLevelReleased;
		this.#host.applyThinkingLevel(thinkingLevel);
		if (changed) {
			const configured: ConfiguredThinkingLevel | undefined = snapshot.autoThinking ? AUTO_THINKING : thinkingLevel;
			this.#recorder.recordSelection(
				() => this.#host.sessionManager.appendThinkingLevelChange(thinkingLevel, configured),
				"effort",
			);
			this.#host.emit({
				type: "thinking_level_changed",
				thinkingLevel,
				...(snapshot.autoThinking ? { configured: AUTO_THINKING, resolved: autoResolvedLevel } : {}),
			});
		}
	}

	/** Publish `effort` as the turn's auto resolution; the transcript records only a changed level. */
	#resolveAutoThinkingLevel(effort: Effort): void {
		this.#thinkingResolution++;
		const shouldPersistResolution = this.#thinkingLevel !== effort;
		this.#autoResolvedLevel = effort;
		this.#thinkingLevel = effort;
		this.#host.applyThinkingLevel(effort);
		if (shouldPersistResolution) {
			this.#host.sessionManager.appendThinkingLevelChange(effort, AUTO_THINKING);
		}
		this.#host.emit({
			type: "thinking_level_changed",
			thinkingLevel: effort,
			configured: AUTO_THINKING,
			resolved: effort,
		});
	}

	/**
	 * True when the currently selected model's family is set to a fast tier —
	 * `priority`, or `ultrafast` on the OpenAI family — the `/fast` on/off state
	 * for the active model. Returns false when no model is selected or the
	 * model exposes no service-tier family (e.g. Fireworks, which has its own
	 * Providers › Fireworks Tier toggle).
	 *
	 * For "is a fast tier actually applied to the next request?" use
	 * {@link isFastModeActive} instead.
	 */
	isFastModeEnabled(): boolean {
		const family = this.#model ? serviceTierFamily(this.#model) : undefined;
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		return tier === "priority" || tier === "ultrafast";
	}

	/** True when the active model's OpenAI family is set to `ultrafast` (`/fast ultra`). */
	isUltrafastModeEnabled(): boolean {
		const model = this.#model;
		return (
			model !== undefined &&
			serviceTierFamily(model) === "openai" &&
			this.#serviceTierByFamily.openai === "ultrafast"
		);
	}

	/**
	 * True when a fast tier is actually realized on the wire for the currently
	 * selected model: `priority` (OpenAI/Google `service_tier`, direct Anthropic
	 * fast mode, or Fireworks priority), or `ultrafast` where the model offers
	 * it. Returns false for tiers the active model can't realize and when no
	 * model is selected.
	 */
	isFastModeActive(): boolean {
		const model = this.#model;
		if (!model || !this.#realizesFastTier(model, this.#serviceTierByFamily)) return false;
		return (
			model.provider !== "anthropic" || !isAnthropicFastModeFallbackDisabled(this.#host.providerSessionState, model)
		);
	}

	/**
	 * Whether a fresh session started on `model` would realize a fast tier from
	 * the configured `tier.*` settings, ignoring this session's `/fast` toggles.
	 * Feeds the next launch's startup status prepaint.
	 */
	isFastModeConfiguredFor(model: Model): boolean {
		const settings = this.#host.settings;
		const tiers = buildServiceTierByFamily(
			cfgTierOpenai.get(settings),
			cfgTierAnthropic.get(settings),
			cfgTierGoogle.get(settings),
		);
		return this.#realizesFastTier(model, tiers);
	}

	#realizesFastTier(model: Model, tiers: ServiceTierByFamily): boolean {
		const tier = serviceTierForModel(this.#host.settings, model, tiers);
		return tier === "ultrafast" ? shouldSendServiceTier(tier, model) : realizesPriorityServiceTier(tier, model);
	}

	/**
	 * Effective wire service-tier for a request to `model`. Fireworks models take
	 * the Priority serving path only when the Providers › Fireworks Tier setting
	 * is `"priority"` (and never for `-fast` variants, whose Fast serving path is
	 * mutually exclusive with Priority). Every other model resolves the live
	 * per-family tier map down to the entry for its family.
	 */
	effectiveServiceTier(model: Model | undefined = this.#model): ServiceTier | undefined {
		return model ? serviceTierForModel(this.#host.settings, model, this.#serviceTierByFamily) : undefined;
	}

	/** The live per-family tier map, or `null` when empty (for session persistence). */
	serviceTierEntry(): ServiceTierByFamily | null {
		return Object.keys(this.#serviceTierByFamily).length > 0 ? this.#serviceTierByFamily : null;
	}

	/** Set one family's tier (or clear it with `undefined`); persists the change. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		if (this.#serviceTierByFamily[family] === tier) return;
		const next: ServiceTierByFamily = { ...this.#serviceTierByFamily };
		if (tier) next[family] = tier;
		else delete next[family];
		this.#applyServiceTierByFamily(next);
	}

	/** Replace the whole per-family tier map; persists + re-arms Anthropic fast mode. */
	#applyServiceTierByFamily(next: ServiceTierByFamily): void {
		// Re-arming Anthropic priority clears the per-session fast-mode auto-disable
		// so the next request actually carries `speed: "fast"` again.
		if (next.anthropic === "priority" && this.#serviceTierByFamily.anthropic !== "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#serviceTierByFamily = next;
		this.#host.sessionManager.appendServiceTierChange(this.serviceTierEntry());
	}

	/**
	 * `/fast on|off` targets the family of the currently selected model: it sets
	 * (or clears) that family's `priority` tier. `off` also clears `ultrafast`.
	 * Returns `false` when the model has no service-tier family, or when it is an
	 * OpenAI-family model that cannot take `priority` (a Codex model whose
	 * discovered tier list omits it), so callers can report that fast mode is
	 * unavailable instead of claiming success.
	 */
	setFastMode(enabled: boolean): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family) {
			this.#host.emitNotice(
				"info",
				"The current model has no service-tier control for /fast to toggle.",
				"priority",
			);
			return false;
		}
		if (!enabled) {
			const tier = this.#serviceTierByFamily[family];
			if (tier === "priority" || tier === "ultrafast") this.setServiceTierFamily(family, undefined);
			return true;
		}
		if (family === "openai" && !shouldSendServiceTier("priority", model)) {
			this.#host.emitNotice(
				"info",
				"The current model does not offer the priority (Fast) service tier.",
				"priority",
			);
			return false;
		}
		if (family === "anthropic" && this.#serviceTierByFamily.anthropic === "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.setServiceTierFamily(family, "priority");
		return true;
	}

	/**
	 * `/fast ultra` sets the OpenAI family to `ultrafast`. Enabling requires the
	 * active model to realize it (first-party OpenAI, or a Codex model whose
	 * discovery advertises the tier); otherwise the tier is left unchanged and
	 * `false` is returned. Disabling clears only an `ultrafast` selection.
	 */
	setUltrafastMode(enabled: boolean): boolean {
		const model = this.#model;
		if (!enabled) {
			if (this.#serviceTierByFamily.openai === "ultrafast") this.setServiceTierFamily("openai", undefined);
			return true;
		}
		if (!model || serviceTierFamily(model) !== "openai" || !shouldSendServiceTier("ultrafast", model)) {
			this.#host.emitNotice("info", "The current model does not offer the Ultrafast service tier.", "priority");
			return false;
		}
		this.setServiceTierFamily("openai", "ultrafast");
		return true;
	}

	toggleFastMode(): boolean {
		if (!this.setFastMode(!this.isFastModeEnabled())) return false;
		return this.isFastModeEnabled();
	}

	/**
	 * Get available thinking levels for current model.
	 */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		if (!this.#model) return [];
		return getSupportedEfforts(this.#model);
	}
}
