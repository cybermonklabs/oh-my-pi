/**
 * Which host hooks each session's `sendUserInput` can give a built-in slash command, scoped to the extension code
 * of that session, so `listUserInputBuiltinCommands()` answers for the session whose extension calls it.
 *
 * A session's extension runtime owns one {@link UserInputRelayScope}. The loader runs factories in it and the
 * runner runs handlers in it, so work they start (timers, connections) keeps it. The scope holds data only, never
 * the hooks, and goes when the runtime goes.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** A host hook that the text-mode `handle` of a host-feature built-in slash command reads. */
export type UserInputRelayHook = "setPlanMode" | "runLoopCommand" | "runGoalCommand" | "startGuidedGoal" | "live";

/** The relay hooks a session's host gives the built-ins its extensions send with `sendUserInput`. */
export type UserInputRelayHooks = ReadonlySet<UserInputRelayHook>;

/** The relay hooks of one session's extension runtime. */
interface UserInputRelayScope {
	relayHooks: UserInputRelayHooks;
}

const NO_RELAY_HOOKS: UserInputRelayHooks = new Set();

const scopes = new WeakMap<object, UserInputRelayScope>();
const activeScope = new AsyncLocalStorage<UserInputRelayScope>();

function scopeOf(runtime: object): UserInputRelayScope {
	let scope = scopes.get(runtime);
	if (!scope) {
		scope = { relayHooks: NO_RELAY_HOOKS };
		scopes.set(runtime, scope);
	}
	return scope;
}

/** Record the relay hooks of the host that runs `sendUserInput` for the session of extension runtime `runtime`. */
export function setUserInputRelayHooks(runtime: object, relayHooks: UserInputRelayHooks): void {
	scopeOf(runtime).relayHooks = relayHooks;
}

/** Give `runtime`, which binds extensions for the session of runtime `owner`, that session's scope. */
export function shareUserInputScope(owner: object, runtime: object): void {
	scopes.set(runtime, scopeOf(owner));
}

/** Run `fn`, extension code of the session of `runtime`, in that session's scope. */
export function runInUserInputScope<T>(runtime: object, fn: () => T): T {
	return activeScope.run(scopeOf(runtime), fn);
}

/** The relay hooks of the session whose extension code is running; none outside extension code. */
export function currentUserInputRelayHooks(): UserInputRelayHooks {
	return activeScope.getStore()?.relayHooks ?? NO_RELAY_HOOKS;
}
