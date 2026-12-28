/**
 * Model query facade exposed to extensions as `ctx.models`.
 *
 * Lets an extension select a model the same way core does — list authenticated models, read the
 * session model, resolve a model string or role alias, and compare model families — without
 * touching the mutable registry or duplicating resolution/family heuristics. Its one write records a
 * failure of a model with the session's router (`recordFailure`); it makes no switch.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import type { ExtensionModelFailure, ExtensionModelQuery } from "./types";

/** The session's routes, which `ctx.models` records into and reads at each call. */
export interface ExtensionModelCooldowns {
	/** {@link ExtensionModelQuery.recordFailure}. */
	recordFailure(model: Model, failure: ExtensionModelFailure): number;
	/** {@link ExtensionModelQuery.cooldownUntil}. */
	cooldownUntil(model: Model): number | undefined;
	/** The route serving the session ({@link ExtensionModelQuery.current}), when the session binds it. */
	current?(): Model | undefined;
}

/**
 * Build the `ctx.models` facade. `getModel` is read lazily so `current()` always
 * reflects the live session model (it can change mid-session via `/model`).
 * `cooldowns` answers from the session's router, read at each call.
 */
export function createExtensionModelQuery(
	modelRegistry: ModelRegistry,
	settings: Settings | undefined,
	getModel: () => Model | undefined,
	cooldowns: ExtensionModelCooldowns,
): ExtensionModelQuery {
	return {
		// A copy: the registry's array is shared by every caller until an input changes.
		list: () => modelRegistry.getAvailable().slice(),
		current: () => cooldowns.current?.() ?? getModel(),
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
		recordFailure: (model, failure) => cooldowns.recordFailure(model, failure),
		cooldownUntil: model => cooldowns.cooldownUntil(model),
	};
}
