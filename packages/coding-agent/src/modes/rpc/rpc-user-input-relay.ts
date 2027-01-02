import type { UserInputRelayHook, UserInputRelayHooks } from "../../extensibility/extensions/user-input-scope";

/**
 * The relay hooks RPC mode's `sendUserInput` host (`slashCommandHost` in `runRpcMode`) gives host-feature
 * built-ins: `runGoalCommand`, `startGuidedGoal` and `live`, and `setPlanMode` unless `headless` (`--no-ui`), whose
 * client shows no plan approval. The CLI gives them to the session's extensions before their factories run.
 */
export function rpcUserInputRelayHooks(headless: boolean): UserInputRelayHooks {
	const hooks: UserInputRelayHook[] = ["runGoalCommand", "startGuidedGoal", "live"];
	return new Set<UserInputRelayHook>(headless ? hooks : ["setPlanMode", ...hooks]);
}
