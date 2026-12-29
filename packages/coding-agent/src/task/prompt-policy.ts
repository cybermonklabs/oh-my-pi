import { type DelegationBias, resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import type { ToolSession } from "..";

/**
 * Delegation bias of `model`, the session's active model unless given (a system prompt build passes the model it
 * renders for), for tool descriptions and prompts that nudge toward subagents; `balanced` before a model is bound.
 */
export function sessionDelegationBias(session: ToolSession, model = session.getActiveModel?.()): DelegationBias {
	return model ? resolveDelegationBias(model) : "balanced";
}
