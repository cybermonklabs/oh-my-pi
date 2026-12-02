/**
 * Model query facade exposed to extensions as `ctx.models`.
 *
 * Read-only: lets an extension select a model the same way core does — list
 * authenticated models, read the session model, resolve a model string or role
 * alias, and compare model families — without touching the mutable registry or
 * duplicating resolution/family heuristics.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { ExtensionModelQuery } from "./types";

/** The session's holds on models, which `ctx.models` reads (and an extension's fallback writes) at each call. */
export interface ExtensionModelHolds {
	/** Whether the session tree's `cyber_policy` closure holds `model` now. */
	heldByCyberPolicy(model: Model): boolean;
	/** When the session's cooldown on `model` ends (epoch ms), or undefined while none holds it. */
	cooldownUntil(model: Model): number | undefined;
	/** Records a fallback the extension made off `from`: its cooldown, and the return to it. */
	recordFallback(from: Model, options?: ExtensionFallbackRecord): void;
}

/** What {@link ExtensionModelHolds.recordFallback} records beyond the model left. */
export interface ExtensionFallbackRecord {
	/** When the cooldown on the model left ends (epoch ms); without it, the backoff `reason` reads as. */
	untilMs?: number;
	/** Why the model failed: its error text. */
	reason?: string;
}

/** The holds of a host with no session: none, and nothing to record. */
export const NO_MODEL_HOLDS: ExtensionModelHolds = {
	heldByCyberPolicy: () => false,
	cooldownUntil: () => undefined,
	recordFallback: () => {},
};

/**
 * Build the `ctx.models` facade. `getModel` is read lazily so `current()` always
 * reflects the live session model (it can change mid-session via `/model`).
 * `holds` answers from the session: its `cyber_policy` closure and its fallback
 * cooldowns, read at each call.
 */
export function createExtensionModelQuery(
	modelRegistry: ModelRegistry,
	settings: Settings | undefined,
	getModel: () => Model | undefined,
	holds: ExtensionModelHolds,
): ExtensionModelQuery {
	return {
		list: () => modelRegistry.getAvailable(),
		current: () => getModel(),
		// resolveModelRoleValue expands a role alias (`@slow`) to its full configured
		// priority list and tries each pattern — the same path core selection uses — so a
		// fallback model lower in the list still resolves. Plain model strings pass through
		// as a single pattern.
		resolve: (spec: string): Model<Api> | undefined =>
			resolveModelRoleValue(spec, modelRegistry.getAvailable(), {
				settings,
				matchPreferences: getModelMatchPreferences(settings),
			}).model,
		family: (model: Model<Api>): string =>
			model.identity.class === "unknown" ? model.provider.toLowerCase() : model.identity.class,
		heldByCyberPolicy: model => holds.heldByCyberPolicy(model),
		cooldownUntil: model => holds.cooldownUntil(model),
		recordFallback: (from, options) => holds.recordFallback(from, options),
	};
}
