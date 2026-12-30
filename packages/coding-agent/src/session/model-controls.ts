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
	formatModelString,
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
import type { AgentSessionEvent } from "./agent-session-events";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import type { EffortResolution, RoleWrite, SelectionIntent, SelectionOutcome, Ticket } from "./selection/types";
import type { EffortStateFields } from "./selection/writers";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "./session-entries";
import type { ServedSessionManager } from "./session-manager";
import { resolveKimiApiFormat } from "./settings-stream-fn";

import { cfgProvidersFireworksTier, cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "./settings";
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

/** The transcript record of an effort change: the effective level and the configured selector. */
export interface EffortRecord {
	readonly level: ThinkingLevel | undefined;
	readonly configured: ConfiguredThinkingLevel | undefined;
}

/** The `thinking_level_changed` event a change of the session's effort announces. */
export type ThinkingLevelChangedEvent = Extract<AgentSessionEvent, { type: "thinking_level_changed" }>;

/**
 * An effort choice as {@link ModelControls.effortChange} derives it from the session's effort state and its model:
 * what the effort state becomes, whether it changes, and what a change records, announces and persists. Nothing is
 * written: the session's commit point writes it ({@link ModelControlsHost.selectNow}).
 */
export interface EffortChange {
	/** The selector chosen, as given: `auto` or a level. */
	readonly level: ConfiguredThinkingLevel | undefined;
	/** The effort state after the choice, with the `auto` bookkeeping started over. */
	readonly snapshot: ThinkingSnapshot;
	/** Whether the choice changes the level the session runs at or its selector: only a change is recorded. */
	readonly changed: boolean;
	/** The transcript record of a change. */
	readonly record: EffortRecord;
	/** The announcement of a change. */
	readonly event: ThinkingLevelChangedEvent;
	/** The global default effort the choice persists, when asked to: `auto`, or a changed level other than `off`. */
	readonly defaultEffort?: ConfiguredThinkingLevel;
	/** A change ends the provider prompt cache key inherited from a parent: the effort is part of the cached prefix. */
	readonly clearsCacheKey: boolean;
}

/**
 * Capabilities borrowed from the owning AgentSession. The controls derive selections and hold no writer: each choice
 * is an intent the session's commit point prepares and commits ({@link select}, {@link selectNow}), and an `auto`
 * level's per-turn state is written by its {@link resolveEffort}.
 */
export interface ModelControlsHost {
	agent: Agent;
	settings: Settings;
	modelRegistry: ModelRegistry;
	/** The session's manager: its selection records are the commit point's, so its record methods do not compile. */
	sessionManager: ServedSessionManager;
	providerSessionState: Map<string, ProviderSessionState>;
	model(): Model | undefined;
	sessionId(): string;
	promptGeneration(): number;
	/** The session's effort state as its commit point last wrote it (`SelectionWriters.effortState`), read only. */
	effort(): EffortStateFields;
	/** The session's one commit of a selection (`SessionCommitPoint.select`). */
	select(intent: SelectionIntent): Promise<SelectionOutcome>;
	/** A selection that names no model, prepared and committed in this step (`SessionCommitPoint.selectNow`). */
	selectNow(intent: SelectionIntent): SelectionOutcome;
	/** A decided choice's basis: the selection generation current now (`SessionCommitPoint.ticket`). */
	ticket(): Ticket;
	/**
	 * Writes an `auto` level's per-turn state, compared and set on the selection generation `options.generation`
	 * (`SessionCommitPoint.resolveEffort`). False when nothing was written.
	 */
	resolveEffort(resolution: EffortResolution, options?: { readonly generation?: number }): boolean;
	clearInheritedProviderPromptCacheKey(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
}

/** An input's effort, selected against the model and effort selection current at preparation. */
export interface InputThinkingCandidate {
	model: Model;
	/** The selection generation the input's effort was selected at. */
	selection: number;
	/** The controls' count of effort resolutions and restores then. */
	resolution: number;
	effort: Effort;
}

/** The options of a model selection for a role ({@link ModelControls.setModel}). */
export interface ModelSelectionOptions {
	selector?: string;
	thinkingLevel?: ThinkingLevel;
	/** Writes the role setting (global) in the selection's commit. */
	persist?: boolean;
	/** The effort the caller chooses with the model. */
	effort?: ConfiguredThinkingLevel;
	/** Whether `effort` also becomes the global default effort. */
	persistEffort?: boolean;
	/** A decided choice: the ticket it was decided at (a role cycle's read). */
	basis?: Ticket;
	/** The caller's own veto, asked in the commit's validation. */
	cancel?: () => boolean;
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort`); recovery paths re-clamp to it. */
	readonly #thinkingLevelCeiling: Effort | undefined;
	/**
	 * Counts the `auto` resolutions and the effort restores: a staged input's effort applies only while none came
	 * since it was staged ({@link applyInputThinking}), beside its selection generation.
	 */
	#thinkingResolution = 0;
	#serviceTierByFamily: ServiceTierByFamily;

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevelCeiling?: Effort;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	get #effort(): EffortStateFields {
		return this.#host.effort();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#effort.thinkingLevel;
	}

	/** Hard per-session effort ceiling every thinking-level change is clamped to. */
	get thinkingLevelCeiling(): Effort | undefined {
		return this.#thinkingLevelCeiling;
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const effort = this.#effort;
		return effort.autoThinking ? AUTO_THINKING : effort.thinkingLevel;
	}

	/** Whether per-turn automatic thinking classification is enabled. */
	get isAutoThinking(): boolean {
		return this.#effort.autoThinking;
	}

	/** Last concrete effort selected by automatic classification. */
	get autoResolvedThinkingLevel(): Effort | undefined {
		return this.#effort.autoResolvedLevel;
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

	/**
	 * The effort state a session starts with under its configured level `level`: `auto` pending until the first turn
	 * at the model's provisional level, a level fitted under the ceiling. Nothing is written.
	 */
	initialThinkingSnapshot(level: ConfiguredThinkingLevel | undefined): ThinkingSnapshot {
		return {
			level:
				level === AUTO_THINKING
					? this.#provisionalLevel(this.#model)
					: clampThinkingLevelToCeiling(this.#model, level, this.#thinkingLevelCeiling),
			auto: level === AUTO_THINKING,
			resolved: undefined,
			baseLevel: undefined,
			baseLevelReleased: false,
		};
	}

	/**
	 * The effort state `level` restores (a transcript's selector, `/new`'s selector applied again): `auto` at the
	 * model's provisional level, a pinned level fitted to the model and the ceiling. Nothing is written.
	 */
	thinkingSnapshotFor(level: ConfiguredThinkingLevel | undefined): ThinkingSnapshot {
		return {
			level:
				level === AUTO_THINKING
					? this.#provisionalLevel(this.#model)
					: this.#resolvePinnedThinkingLevel(level, this.#model),
			auto: level === AUTO_THINKING,
			resolved: undefined,
			baseLevel: undefined,
			baseLevelReleased: false,
		};
	}

	/** Captures an exact thinking snapshot before a session switch so rollback restores it whole. */
	captureThinkingSnapshot(): ThinkingSnapshot {
		const effort = this.#effort;
		return {
			level: effort.thinkingLevel,
			auto: effort.autoThinking,
			resolved: effort.autoResolvedLevel,
			baseLevel: effort.autoBaseLevel,
			baseLevelReleased: effort.autoBaseLevelReleased,
		};
	}

	/**
	 * The session restored its effort state outside a selection (a transcript's level, a switch's rollback): an input
	 * staged before it no longer applies.
	 */
	noteEffortRestored(): void {
		this.#thinkingResolution++;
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
	 * Selects `model` for `role` through the session's commit point: the model, its route and context, its record
	 * naming `role`, the role setting `persist` writes and its effort are written in one commit. The effort is the
	 * caller's `effort` (the global default too with `persistEffort`), else the model's configured default level or the
	 * current level (or `auto`) applied again. Throws when the selection fails (no credential, metadata, history or
	 * route); `{ switched: false }` when a newer selection superseded a decided one (`basis`) or the caller's `cancel`
	 * vetoed it, with nothing written.
	 */
	async setModel(
		model: Model,
		role: string = "default",
		options?: ModelSelectionOptions,
	): Promise<{ switched: boolean }> {
		const effort =
			options?.effort !== undefined
				? this.effortChange(options.effort, { model, persist: options.persistEffort })
				: this.effortChange(this.effortWithModel(model, model.thinking?.defaultLevel), { model });
		const roles: RoleWrite[] = options?.persist
			? [
					{
						role,
						value: formatRoleModelValue(
							this.#host.settings,
							this.#host.modelRegistry,
							role,
							model,
							options.selector,
							options.thinkingLevel,
						),
						scope: "global",
					},
				]
			: [];
		const outcome = await this.#host.select(
			this.#modelSelection(
				model,
				effort,
				{
					roles,
					recordRole: role,
					...(effort.defaultEffort !== undefined ? { defaultEffort: effort.defaultEffort } : {}),
					...(options?.basis ? { basis: options.basis } : {}),
					...(options?.cancel ? { cancel: options.cancel } : {}),
				},
				options?.effort === undefined ? { preferredDefault: model.thinking?.defaultLevel } : undefined,
			),
		);
		return { switched: this.#afterModelCommit(outcome, model, effort) };
	}

	/**
	 * The intent of selecting `model` at the effort `effort` derives. The effort is set again even when it stays, as
	 * every model selection starts the `auto` bookkeeping over; only a changed effort is recorded beside the model.
	 * With `reapply` (no effort chosen with the model), the effort is the session's selector applied again, read in
	 * the preparation's last step, so an effort chosen while the selection awaits is the one fitted to the model.
	 */
	#modelSelection(
		model: Model,
		effort: EffortChange,
		intent: Omit<SelectionIntent, "model" | "effort" | "record">,
		reapply?: { readonly preferredDefault: ThinkingLevel | undefined },
	): SelectionIntent {
		if (reapply) {
			const preferred = reapply.preferredDefault;
			return {
				...intent,
				model,
				effort: { kind: "reapply", ...(preferred !== undefined ? { preferredDefault: preferred } : {}) },
				record: "derive",
			};
		}
		return {
			...intent,
			model,
			effort: { kind: "set", level: effort.level },
			record: effort.changed
				? "derive"
				: {
						model: {
							selector: formatModelString(model),
							role: intent.recordRole ?? intent.roles?.[0]?.role ?? "default",
						},
					},
		};
	}

	/**
	 * After a model selection's commit: its steps that are no selection write (the model's use, the inherited cache
	 * key a changed effort ends). True when it committed; throws its error when it failed. A step of the commit that
	 * failed after it (its journal record) is thrown too, once those steps ran: the selection stays made, and the
	 * caller reports the failure as a step after it (an RPC open's `failuresAfterCommit`).
	 */
	#afterModelCommit(outcome: SelectionOutcome, model: Model, effort: EffortChange): boolean {
		if (outcome.kind === "failed") throw outcome.error;
		if (outcome.kind !== "committed") return false;
		this.#host.settings.getStorage()?.recordModelUsage(`${model.provider}/${model.id}`);
		if (effort.changed && effort.clearsCacheKey) this.#host.clearInheritedProviderPromptCacheKey();
		if (outcome.failuresAfterCommit.length > 0) throw outcome.failuresAfterCommit[0];
		return true;
	}

	/**
	 * Set model temporarily (for this session only): saved to the session log but NOT to settings, through the
	 * session's commit point. `thinkingLevel` is the effort chosen with it; else the model's configured default level,
	 * or the current level (or `auto`), applied again. Its record names the `temporary` role, or the ephemeral one.
	 * Returns whether the selection committed.
	 * @throws Error if no API key available for the model, or the selection otherwise fails
	 */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean },
	): Promise<boolean> {
		const effort = this.effortChange(thinkingLevel ?? this.effortWithModel(model, model.thinking?.defaultLevel), {
			model,
		});
		const outcome = await this.#host.select(
			this.#modelSelection(
				model,
				effort,
				{ recordRole: options?.ephemeral ? EPHEMERAL_MODEL_CHANGE_ROLE : "temporary" },
				thinkingLevel === undefined ? { preferredDefault: model.thinking?.defaultLevel } : undefined,
			),
		);
		return this.#afterModelCommit(outcome, model, effort);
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
		await this.setModel(entry.model, entry.role, {
			effort: entry.explicitThinkingLevel ? entry.thinkingLevel : undefined,
		});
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
		// A decided choice: the cycle steps from the roles and the model current now, so a selection that commits
		// before it supersedes it.
		const basis = this.#host.ticket();
		const cycle = this.getRoleModelCycle(roleOrder);
		if (!cycle || cycle.models.length <= 1) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next = cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length];

		const { switched } = await this.setModel(next.model, next.role, {
			basis,
			effort: next.explicitThinkingLevel ? next.thinkingLevel : undefined,
		});
		if (!switched) return undefined;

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
		const scopedModels = await this.#getScopedModelsWithApiKey();
		if (scopedModels.length <= 1) return undefined;

		// A decided choice: the cycle steps from the model current now, so a selection that commits before it
		// supersedes it.
		const basis = this.#host.ticket();
		const currentModel = this.#model;
		let currentIndex = scopedModels.findIndex(sm => modelsAreEqual(sm.model, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];

		// The scoped model's configured thinking level, preserving auto.
		const effort = this.effortChange(this.isAutoThinking ? AUTO_THINKING : next.thinkingLevel, { model: next.model });
		const outcome = await this.#host.select(this.#modelSelection(next.model, effort, { basis }));
		if (!this.#afterModelCommit(outcome, next.model, effort)) return undefined;

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	async #cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		// A decided choice: the cycle steps from the model current now, so a selection that commits before it
		// supersedes it.
		const basis = this.#host.ticket();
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

		// The current thinking level (or auto), applied again for the newly selected model.
		const effort = this.effortChange(this.effortWithModel(nextModel), { model: nextModel });
		const outcome = await this.#host.select(this.#modelSelection(nextModel, effort, { basis }));
		if (!this.#afterModelCommit(outcome, nextModel, effort)) return undefined;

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

	#resolvePinnedThinkingLevel(level: ThinkingLevel | undefined, model: Model | undefined) {
		return resolveThinkingLevelForModel(model, clampThinkingLevelToCeiling(model, level, this.#thinkingLevelCeiling));
	}

	/** The level `auto` thinks at on `model` before a classification resolves one, under the ceiling. */
	#provisionalLevel(model: Model | undefined): ThinkingLevel | undefined {
		return clampThinkingLevelToCeiling(model, resolveProvisionalAutoLevel(model), this.#thinkingLevelCeiling);
	}

	/**
	 * The selector a model selection applies again with `model` when its caller chooses none: `auto` stays `auto`;
	 * otherwise `preferredDefault` (the model's configured default level) or the current level, for a model whose
	 * thinking is verified.
	 */
	effortWithModel(model: Model, preferredDefault?: ThinkingLevel): ConfiguredThinkingLevel | undefined {
		const effort = this.#effort;
		if (effort.autoThinking) return AUTO_THINKING;
		return automaticThinkingLevel(model, preferredDefault ?? effort.thinkingLevel);
	}

	/**
	 * Derives the choice of `level` on `options.model` (default: the requested model) from the session's effort state:
	 * `auto` at the model's provisional level, a pinned level fitted to the model and the ceiling. Entering `auto`
	 * records its provisional level with `configured: "auto"`, giving external readers an authoritative selection
	 * receipt before the next user turn. Leaving `auto` is a change even when the effective level stays (else the
	 * latest entry keeps `configured: "auto"` and a resume re-enables auto). `persist` makes `auto`, or a changed level
	 * other than `off`, the global default. Nothing is written.
	 */
	effortChange(
		level: ConfiguredThinkingLevel | undefined,
		options?: { model?: Model; persist?: boolean },
	): EffortChange {
		const model = options && "model" in options ? options.model : this.#model;
		const current = this.#effort;
		const fresh = { resolved: undefined, baseLevel: undefined, baseLevelReleased: false };
		if (level === AUTO_THINKING) {
			const provisional = this.#provisionalLevel(model);
			return {
				level,
				snapshot: { level: provisional, auto: true, ...fresh },
				changed: !current.autoThinking || current.thinkingLevel !== provisional,
				record: { level: provisional, configured: AUTO_THINKING },
				event: { type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING },
				...(options?.persist ? { defaultEffort: AUTO_THINKING } : {}),
				clearsCacheKey: !current.autoThinking,
			};
		}
		const effective = this.#resolvePinnedThinkingLevel(level, model);
		const changed = current.autoThinking || effective !== current.thinkingLevel;
		return {
			level,
			snapshot: { level: effective, auto: false, ...fresh },
			changed,
			record: { level: effective, configured: effective },
			event: { type: "thinking_level_changed", thinkingLevel: effective },
			...(changed && options?.persist && effective !== undefined && effective !== ThinkingLevel.Off
				? { defaultEffort: effective }
				: {}),
			clearsCacheKey: changed,
		};
	}

	/**
	 * Select the thinking level: an effort-only intent the session's commit point commits in this step (the controls
	 * hold no writer, design section 5; `auto` enables per-turn classification, {@link effortChange}). A
	 * `selection: "explicit"` choice (a person's or an extension's) ends a prewalk hand-off in its commit; an automatic
	 * one (a recovery, a keyword) does not. Only a change is recorded, announced and, with `persist`, saved as the
	 * global default. Returns whether the choice committed.
	 */
	selectThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		persist: boolean = false,
		selection: "explicit" | "automatic" = "explicit",
	): boolean {
		const change = this.effortChange(level, { persist });
		const outcome = this.#host.selectNow({
			selection,
			effort: { kind: "set", level },
			...(change.defaultEffort !== undefined ? { defaultEffort: change.defaultEffort } : {}),
			record: change.changed ? "derive" : "none",
		});
		if (outcome.kind === "failed") {
			logger.warn("The thinking level was not set", { error: String(outcome.error) });
			return false;
		}
		if (outcome.kind !== "committed") return false;
		if (change.changed && change.clearsCacheKey) this.#host.clearInheritedProviderPromptCacheKey();
		return true;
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
	 * @returns New selector, or undefined if model doesn't support thinking or the choice did not commit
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

		return this.selectThinkingLevel(nextLevel) ? nextLevel : undefined;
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
	 * The level is written only while the selection current when the classification started still is: a selection
	 * that committed meanwhile is the later choice ({@link ModelControlsHost.resolveEffort}).
	 * Never throws into the turn, and never leaves `auto`.
	 */
	async applyAutoThinkingLevel(promptText: string, generation: number, solutionSpace?: string): Promise<void> {
		const model = this.#model;
		if (!model?.reasoning || model.thinking?.unverified) return;
		// Models with reasoning but no controllable effort surface (devin-agent
		// Cascade routes effort via sibling model ids, not a wire param) have
		// nothing to pick — skip classification rather than discard its result.
		if (getSupportedEfforts(model).length === 0) return;
		const selection = this.#host.ticket().generation;

		const ultrathink = this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink");
		const baseLevel = this.#effort.autoBaseLevel;
		let resolved: Effort | undefined;
		if (ultrathink) {
			// The user explicitly asked for maximum thinking; bypass the classifier
			// (and the `providers.autoThinkingMaxEffort` ceiling) and jump straight
			// to the highest supported level for this model.
			resolved = clampAutoThinkingEffort(model, Effort.Max);
		} else if (
			baseLevel !== undefined &&
			!this.#effort.autoBaseLevelReleased &&
			!effortChangeKeepsPrefix(model, resolveKimiApiFormat(this.#host.settings))
		) {
			// The level goes out as the request's own effort, ahead of every cached message: another level would write
			// the whole conversation to the cache again with no new content before it.
			resolved = baseLevel;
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
		if (this.#host.promptGeneration() !== generation || !this.isAutoThinking) return;

		const effort = clampThinkingLevelToCeiling(
			model,
			resolved ?? this.#effort.autoBaseLevel ?? resolveProvisionalAutoLevel(model),
			this.#thinkingLevelCeiling,
		);
		if (effort === undefined) return;
		// The ordinary level an `ultrathink` turn leaves for the next one; a failed classification resolved none. It is
		// kept once this turn's run starts, so a turn canceled before it is sent fixes no level for the next one.
		const pendingBase = !ultrathink && resolved !== undefined ? effort : undefined;
		this.#thinkingResolution++;
		this.#host.resolveEffort({ kind: "classified", level: effort, pendingBase }, { generation: selection });
	}

	/**
	 * The user turn whose classification {@link applyAutoThinkingLevel} ran is being sent: keep the level it resolved
	 * for the turns after it.
	 */
	commitAutoThinkingLevel(): void {
		this.#host.resolveEffort({ kind: "keep-base" });
	}

	/**
	 * A cut (a compaction, or `/clear`) rewrote the cached conversation: the next user turn on `auto` classifies its
	 * level again, also where the level it resolved stays ({@link applyAutoThinkingLevel}).
	 */
	releaseAutoThinkingLevel(): void {
		this.#host.resolveEffort({ kind: "release-base" });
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
		const selection = this.#host.ticket().generation;
		// A redelivery can refresh an automatic resolution, not a different selection or route (another API of the
		// model is another route: per-message effort follows the API).
		if (previous && (previous.selection !== selection || !isSameServingRoute(model, previous.model))) {
			return false;
		}
		const floor = getSupportedEfforts(model)[0];
		if (floor === undefined) return false;
		if (stage) {
			stage({ model, selection, resolution: this.#thinkingResolution, effort: floor });
		} else this.#lowerEffort(floor);
		return true;
	}

	/** On `auto`, `level` is the turn's resolution; a pinned level is chosen lower, never raised. */
	#lowerEffort(level: Effort): boolean {
		if (this.isAutoThinking) {
			this.#thinkingResolution++;
			return this.#host.resolveEffort({ kind: "lowered", level });
		}
		if (!this.#shouldLowerPinnedEffort(level)) return false;
		// An automatic choice: a keyword or an input's effort keeps a prewalk hand-off.
		this.selectThinkingLevel(level, false, "automatic");
		return true;
	}

	#shouldLowerPinnedEffort(floor: Effort): boolean {
		const current = toReasoningEffort(this.#effort.thinkingLevel);
		return current !== undefined && THINKING_EFFORTS.indexOf(floor) < THINKING_EFFORTS.indexOf(current);
	}

	/** Apply the owning input's effort only while its selection and route ({@link isSameServingRoute}) are current. */
	applyInputThinking(candidate: InputThinkingCandidate, requestModel: Model): boolean {
		if (
			candidate.selection !== this.#host.ticket().generation ||
			candidate.resolution !== this.#thinkingResolution ||
			!this.#model ||
			!isSameServingRoute(this.#model, candidate.model) ||
			!isSameServingRoute(requestModel, candidate.model)
		) {
			return false;
		}
		return this.#lowerEffort(candidate.effort);
	}

	/** Captures the active thinking configuration so a withdrawn queued-batch commit can roll back `applyChillax`. */
	snapshotThinkingState(): ThinkingStateSnapshot {
		const effort = this.#effort;
		return {
			thinkingLevel: effort.thinkingLevel,
			autoThinking: effort.autoThinking,
			autoResolvedLevel: effort.autoResolvedLevel,
			autoBaseLevel: effort.autoBaseLevel,
			autoBaseLevelReleased: effort.autoBaseLevelReleased,
		};
	}

	/**
	 * The thinking state captured by {@link snapshotThinkingState}, fitted to the current model and the effort
	 * ceiling as {@link selectThinkingLevel} fits a level: a rollback that kept a model the user picked meanwhile lands
	 * the snapshot on a model it was not taken on. Returned with whether it changes the session's state and what a
	 * change records and announces; nothing is written.
	 */
	fitThinkingState(snapshot: ThinkingStateSnapshot): {
		snapshot: ThinkingSnapshot;
		changed: boolean;
		record: EffortRecord;
		event: ThinkingLevelChangedEvent;
	} {
		const model = this.#model;
		const ceiling = this.#thinkingLevelCeiling;
		let thinkingLevel: ThinkingLevel | undefined;
		if (snapshot.autoThinking && snapshot.autoResolvedLevel === undefined) {
			// Auto that no classification resolved yet thinks at the model's provisional level.
			thinkingLevel = this.#provisionalLevel(model);
		} else {
			const resolved = resolveThinkingLevelForModel(
				model,
				clampThinkingLevelToCeiling(model, snapshot.thinkingLevel, ceiling),
			);
			thinkingLevel =
				resolved === ThinkingLevel.Off ? resolved : clampThinkingLevelToCeiling(model, resolved, ceiling);
		}
		const autoResolvedLevel = snapshot.autoResolvedLevel === undefined ? undefined : toReasoningEffort(thinkingLevel);
		const current = this.#effort;
		const changed =
			current.thinkingLevel !== thinkingLevel ||
			current.autoThinking !== snapshot.autoThinking ||
			current.autoResolvedLevel !== autoResolvedLevel;
		const configured: ConfiguredThinkingLevel | undefined = snapshot.autoThinking ? AUTO_THINKING : thinkingLevel;
		return {
			snapshot: {
				level: thinkingLevel,
				auto: snapshot.autoThinking,
				resolved: autoResolvedLevel,
				baseLevel: snapshot.autoBaseLevel,
				baseLevelReleased: snapshot.autoBaseLevelReleased,
			},
			changed,
			record: { level: thinkingLevel, configured },
			event: {
				type: "thinking_level_changed",
				thinkingLevel,
				...(snapshot.autoThinking ? { configured: AUTO_THINKING, resolved: autoResolvedLevel } : {}),
			},
		};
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
