import { AsyncLocalStorage } from "node:async_hooks";
import { FetchRefusedError } from "@oh-my-pi/pi-utils/fetch-retry";
import { markHeldModelCall } from "./error/flags";
import type { Api, AssistantMessage, Model, StreamOptions } from "./types";
import { AssistantMessageEventStream } from "./utils/event-stream";

/**
 * A process-wide check on model calls. `stream` and `streamSimple` (so `complete` and `completeSimple` too), native
 * judgments of a catalog model and pi-agent's remote compaction ask the registered guards before they build a request.
 * They ask again after the last wait of a call: for its key, for its provider slot, or on a `beforeDispatch` that holds
 * it (a process pause), a provider's own repeat of the request included. A host can so hold a model for every caller at
 * once, without each caller checking for itself.
 *
 * A guard registered with a scope sees only the calls made inside {@link runInModelCallScope} with that scope, and the
 * calls made outside every scope; a guard without one sees every call. So one host's guard does not hold another
 * host's calls in the same process when both enter their scopes.
 *
 * No guard sees a call whose model the caller's router chose for it (`StreamOptions.routeChosen`), unless a
 * `beforeDispatch` held it: the choice is then as old as the hold.
 */
export interface ModelCallGuard {
	/** A reason when no request may go to `model` now; `undefined` lets the call through. */
	refuse(model: Model<Api>): string | undefined;
}

/**
 * A model call a {@link ModelCallGuard} held: no request was sent. Its message is the guard's reason; it is never a
 * provider's refusal, whatever that reason says (`isHeldModelCall`).
 */
export class ModelCallRefusedError extends FetchRefusedError {
	readonly provider: string;
	readonly model: string;

	constructor(model: Model<Api>, reason: string) {
		super(reason);
		this.name = "ModelCallRefusedError";
		this.provider = model.provider;
		this.model = model.id;
		markHeldModelCall(this);
	}
}

interface GuardEntry {
	readonly guard: ModelCallGuard;
	readonly scope: object | undefined;
}

const guards = new Set<GuardEntry>();
const scopeStorage = new AsyncLocalStorage<object>();

/**
 * Registers `guard` for the model calls of this process: with `scope`, only those made inside that
 * scope or outside every scope. Returns its removal.
 */
export function addModelCallGuard(guard: ModelCallGuard, scope?: object): () => void {
	const entry: GuardEntry = { guard, scope };
	guards.add(entry);
	return () => {
		guards.delete(entry);
	};
}

/**
 * What a model-call scope may say about the calls made inside it. Any object is a scope; one with
 * `ownerSessionId` names the session those calls are made for.
 */
export interface ModelCallScope {
	/**
	 * The session a call inside the scope is made for when it has no session id of its own
	 * (`StreamOptions.ownerSessionId`). Read per call, so it follows a session that changes its id.
	 */
	readonly ownerSessionId?: () => string | undefined;
}

/** Runs `fn` with `scope` as the scope of every model call it makes, across its awaits and timers. */
export function runInModelCallScope<T>(scope: object | undefined, fn: () => T): T {
	return scope === undefined ? fn() : scopeStorage.run(scope, fn);
}

/** The session the innermost model-call scope around this call names, if it names one ({@link ModelCallScope}). */
export function modelCallScopeOwner(): string | undefined {
	const scope: ModelCallScope | undefined = scopeStorage.getStore();
	return typeof scope?.ownerSessionId === "function" ? scope.ownerSessionId() : undefined;
}

function holdReason(model: Model<Api>): string | undefined {
	if (guards.size === 0) return undefined;
	const current = scopeStorage.getStore();
	for (const { guard, scope } of guards) {
		if (current !== undefined && scope !== undefined && scope !== current) continue;
		const reason = guard.refuse(model);
		if (reason !== undefined) return reason;
	}
	return undefined;
}

/** The stream a call to `model` ends with while a guard holds it: no request, one error naming the guard's reason. */
export function heldModelCall(
	model: Model<Api>,
	options?: Pick<StreamOptions, "routeChosen">,
): AssistantMessageEventStream | undefined {
	const reason = options?.routeChosen ? undefined : holdReason(model);
	if (reason === undefined) return undefined;
	const failure: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: reason,
		timestamp: Date.now(),
	};
	markHeldModelCall(failure);
	const events = new AssistantMessageEventStream();
	events.push({ type: "start", partial: failure });
	events.push({ type: "error", reason: "error", error: failure });
	return events;
}

/** {@link heldModelCall} for a request-style call: throws {@link ModelCallRefusedError} while a guard holds `model`. */
export function assertModelCallAllowed(model: Model<Api>): void {
	const reason = holdReason(model);
	if (reason !== undefined) throw new ModelCallRefusedError(model, reason);
}
