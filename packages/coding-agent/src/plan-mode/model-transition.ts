/**
 * Plan-mode model transition policy.
 *
 * Plan mode drives the active session model from the `plan` role: it switches
 * to the plan model on entry and restores the pre-plan model on exit. The same
 * policy also runs when the `plan` role is reassigned mid-planning, so a
 * correction to the wrong plan model takes effect at the next turn boundary
 * (issue #5657).
 *
 * This module holds only the pure decision — what transition a given
 * (current model, resolved role, streaming) triple implies — so the branching
 * is testable without a live session or TUI. The interactive mode performs the
 * resulting side effect.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import { isSameServingRoute, type ResolvedModelRoleValue } from "../config/model-resolver";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { ResolvedRoleModel } from "@oh-my-pi/pi-tui/overlays/model-picker";

/**
 * Whether the session already serves `target`'s route, so moving to it would change nothing: the same route string
 * and the same API ({@link isSameServingRoute}). A row of one model on another API is another route — it reads
 * another history, another provider session and another prompt cache — so plan mode switches to it like any other
 * model. False when the session holds no model, as a comparison with nothing was before.
 */
export function servesSameRoute(current: Model | undefined, target: Model): boolean {
	return current !== undefined && isSameServingRoute(current, target);
}

/**
 * The index in `models` of the entry whose application lands where restoring `restored` lands: the same serving
 * route ({@link servesSameRoute}) and, for an entry that names a thinking level of its own, that level. `-1` when
 * no entry does, which makes the operator's tier pick a real choice rather than the restore the session performs
 * anyway.
 */
export function restoredPlanCycleIndex(
	models: readonly ResolvedRoleModel[],
	restored: { model: Model; thinkingLevel?: ConfiguredThinkingLevel },
): number {
	return models.findIndex(entry => {
		if (!servesSameRoute(entry.model, restored.model)) return false;
		if (!entry.explicitThinkingLevel) return true;
		return entry.thinkingLevel === restored.thinkingLevel;
	});
}

/** The action implied by resolving the `plan` role against the active model. */
export type PlanModelTransition =
	/** Already on the plan model with no thinking-level change to apply. */
	| { kind: "none" }
	/** Same model; only the plan role's explicit thinking level differs. */
	| { kind: "thinking"; thinkingLevel: ConfiguredThinkingLevel }
	/**
	 * Switch to `model`. `deferred` is set when the session is mid-stream: the
	 * switch must wait for the current turn to end (a live `setModelTemporary`
	 * resets the provider session), so the caller queues it instead.
	 */
	| { kind: "apply"; model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined; deferred: boolean };

/**
 * Decide how to reconcile the active model with the resolved `plan` role.
 *
 * @param currentModel - The session's active model, or `undefined` before one is set.
 * @param resolved - The `plan` role resolved against the available models.
 * @param isStreaming - Whether the session is mid-turn (forces a deferred switch).
 */
export function resolvePlanModelTransition(
	currentModel: Model | undefined,
	resolved: ResolvedModelRoleValue,
	isStreaming: boolean,
): PlanModelTransition {
	if (!resolved.model) return { kind: "none" };
	const planThinkingLevel = resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined;
	if (servesSameRoute(currentModel, resolved.model)) {
		return planThinkingLevel ? { kind: "thinking", thinkingLevel: planThinkingLevel } : { kind: "none" };
	}
	return { kind: "apply", model: resolved.model, thinkingLevel: planThinkingLevel, deferred: isStreaming };
}
