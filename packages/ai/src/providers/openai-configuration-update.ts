/**
 * Mid-conversation reasoning effort via `configuration_update` input items
 * (GPT-6 family; `model.compat.supportsConfigurationUpdate`).
 *
 * The request-level `reasoning.effort` is pinned to the value of the session's
 * first request so the cached prompt prefix survives an effort change. Each
 * later change is carried as a `configuration_update` item inserted at the
 * tail of the transcript — before the user message it takes effect on, or
 * after the latest tool result when the level changes inside a tool loop — and
 * replayed at that position on every subsequent request until another update
 * overrides it. Mirrors the Anthropic provider's stable `output_config.effort`
 * planning.
 *
 * Used by both the platform Responses provider and the Codex provider; the
 * state lives in each provider's session state, keyed per conversation. A side
 * request plans against a copy of its parent conversation's state (see
 * {@link resolveOpenAIEffortControlState}), so it sends the parent's prefix.
 *
 * Wire constraints (OpenAI reasoning guide): the GPT-6 family supports the item
 * in standard (not `pro`) reasoning mode, adjacent updates are rejected, and
 * `/responses/compact` rejects histories containing them — V1 compaction is
 * built outside this planner and never carries the items. V2 compaction
 * re-issues the turn on `/responses` and replays them from a forked state
 * (`forkEffortControls`), so it reads the turn's cached prefix.
 */

import type { AssistantMessage, Message, Model, ResponsesEffortControls } from "../types";

/** `configuration_update` input item; only `reasoning.effort` is updatable. */
export interface ConfigurationUpdateItem {
	type: "configuration_update";
	reasoning: { effort: string };
}

interface EffortTransition<TEffort extends string> {
	/** Input-array position the item is spliced into (before `input[index]`). */
	index: number;
	/** Fingerprint of `input[index - 1]` at record time; a mismatch means the history was rewritten. */
	anchor: string;
	effort: TEffort;
}

/** Per-conversation effort baseline and recorded transitions. */
export interface OpenAIEffortControlState<TEffort extends string = string> {
	sessionId: string;
	baseEffort?: TEffort;
	/**
	 * Where a conversation that sends no `configuration_update` items set its baseline: the
	 * request's input length and the fingerprint of its last item. A history rewritten there
	 * (a compaction) drops the baseline.
	 */
	baseAnchor?: Omit<EffortTransition<TEffort>, "effort">;
	currentEffort?: TEffort;
	transitions: EffortTransition<TEffort>[];
	/** Efforts rejected by the endpoint and remapped via reasoning-effort fallback. */
	fallbackEfforts?: Record<string, TEffort>;
}

export function createOpenAIEffortControlState<TEffort extends string>(
	sessionId: string,
): OpenAIEffortControlState<TEffort> {
	return { sessionId, transitions: [] };
}

const MAX_EFFORT_CONTROL_STATES = 16;

/**
 * Fetch (or create) the control state for one conversation from a provider's
 * bounded per-session map, refreshing its LRU slot.
 */
function getOpenAIEffortControlState<TEffort extends string>(
	states: Map<string, OpenAIEffortControlState<TEffort>>,
	key: string,
	sessionId: string,
): OpenAIEffortControlState<TEffort> {
	const existing = states.get(key);
	if (existing) {
		states.delete(key);
		states.set(key, existing);
		return existing;
	}
	const created = createOpenAIEffortControlState<TEffort>(sessionId);
	states.set(key, created);
	if (states.size > MAX_EFFORT_CONTROL_STATES) {
		const oldest = states.keys().next().value;
		if (oldest !== undefined) states.delete(oldest);
	}
	return created;
}

/**
 * Control state a Responses or Codex request plans against. A side request
 * (`parentSessionId`) or a `fork` of its own session gets a throwaway copy of
 * the source state, fresh when it has none: it replays the source's updates,
 * and its own effort change never reaches the source. Other requests get
 * their session's state.
 */
export function resolveOpenAIEffortControlState<TEffort extends string>(
	states: Map<string, OpenAIEffortControlState<TEffort>>,
	keyOf: (sessionId: string) => string,
	sessionId: string,
	parentSessionId: string | undefined,
	fork = false,
	/** Where the parent's states live: `states`, or the parent's own map (`parentProviderSessionState`). */
	parentStates: Map<string, OpenAIEffortControlState<TEffort>> | undefined,
): OpenAIEffortControlState<TEffort> {
	const ownSession = parentSessionId === undefined || parentSessionId === sessionId;
	if (ownSession && !fork) return getOpenAIEffortControlState(states, keyOf(sessionId), sessionId);
	const source = ownSession ? states.get(keyOf(sessionId)) : parentStates?.get(keyOf(parentSessionId));
	return source ? { ...structuredClone(source), sessionId } : createOpenAIEffortControlState(sessionId);
}

/** The state a request planned against, to record on its response ({@link ResponsesEffortControls}). */
export function openAIEffortControlsRecord(
	state: OpenAIEffortControlState<string>,
): ResponsesEffortControls | undefined {
	if (state.baseEffort === undefined || state.currentEffort === undefined) return undefined;
	return {
		baseEffort: state.baseEffort,
		...(state.baseAnchor ? { baseAnchor: { index: state.baseAnchor.index, anchor: state.baseAnchor.anchor } } : {}),
		currentEffort: state.currentEffort,
		transitions: state.transitions.map(({ index, anchor, effort }) => ({ index, anchor, effort })),
	};
}

/** Records the effort a request kept stable on its response, for a later request to plan against. */
export function recordOpenAIEffortControls(
	output: AssistantMessage,
	controls: ResponsesEffortControls | undefined,
): void {
	if (controls) output.responsesEffortControls = controls;
	else delete output.responsesEffortControls;
}

/**
 * Seed a control state that holds nothing (the provider session state lost it: a restart) from the
 * newest record `model`'s responses in `messages` carry. A record with an effort `isEffort` rejects
 * seeds nothing. The plan checks the record's anchors against the request's input as it checks its own.
 */
export function seedOpenAIEffortControlState<TEffort extends string>(
	state: OpenAIEffortControlState<TEffort>,
	model: Pick<Model, "provider" | "id">,
	messages: readonly Message[],
	isEffort: (effort: string) => effort is TEffort,
): void {
	if (state.baseEffort !== undefined || state.transitions.length > 0) return;
	let record: ResponsesEffortControls | undefined;
	for (let index = messages.length - 1; index >= 0 && !record; index--) {
		const message = messages[index]!;
		if (message.role === "assistant" && message.provider === model.provider && message.model === model.id) {
			record = message.responsesEffortControls;
		}
	}
	if (!record) return;
	const { baseEffort, currentEffort, transitions } = record;
	if (!isEffort(baseEffort) || !isEffort(currentEffort)) return;
	const seeded: EffortTransition<TEffort>[] = [];
	for (const { index, anchor, effort } of transitions) {
		if (!isEffort(effort)) return;
		seeded.push({ index, anchor, effort });
	}
	state.baseEffort = baseEffort;
	state.baseAnchor = record.baseAnchor
		? { index: record.baseAnchor.index, anchor: record.baseAnchor.anchor }
		: undefined;
	state.currentEffort = currentEffort;
	state.transitions = seeded;
}

/** Release one conversation's effort state from the Responses and Codex `releaseSession` implementations. */
export function releaseOpenAIEffortControlSession<TEffort extends string>(
	states: Map<string, OpenAIEffortControlState<TEffort>>,
	sessionId: string,
): void {
	for (const [key, state] of states) {
		if (state.sessionId === sessionId) states.delete(key);
	}
}

interface AnchorableItem {
	type?: string | null;
	role?: string;
	id?: string | null;
	status?: string | null;
}

/**
 * Fingerprint of the item a transition sits after. Output-only lifecycle
 * fields are excluded: a live response item carries `id`/`status` that the
 * sanitized replay of the same item drops.
 */
function effortControlAnchor(input: readonly AnchorableItem[], index: number): string {
	if (index === 0) return "";
	const item = input[index - 1];
	if (!item) return "";
	const { id: _id, status: _status, ...stable } = item;
	return String(Bun.hash(JSON.stringify(stable)));
}

function resetOpenAIEffortControlState(state: OpenAIEffortControlState<string>): void {
	state.baseEffort = undefined;
	state.baseAnchor = undefined;
	state.currentEffort = undefined;
	state.transitions = [];
}

/**
 * Sync the conversation effort state after a request succeeded via a reasoning-effort fallback,
 * so subsequent turns and forked compaction requests reuse the accepted effort instead of
 * re-sending the rejected one.
 */
export function applyEffortFallbackToControlState<TEffort extends string>(
	state: OpenAIEffortControlState<TEffort>,
	rejectedEffort: string | undefined,
	fallbackEffort: TEffort | null,
): void {
	if (fallbackEffort === null) {
		resetOpenAIEffortControlState(state);
		return;
	}
	if (rejectedEffort !== undefined) {
		state.fallbackEfforts = { ...state.fallbackEfforts, [rejectedEffort]: fallbackEffort };
	}
	if (rejectedEffort === undefined || state.baseEffort === rejectedEffort) {
		state.baseEffort = fallbackEffort;
	}
	if (rejectedEffort === undefined || state.currentEffort === rejectedEffort) {
		state.currentEffort = fallbackEffort;
	}
	for (const transition of state.transitions) {
		if (rejectedEffort === undefined || transition.effort === rejectedEffort) {
			transition.effort = fallbackEffort;
		}
	}
	let active = state.baseEffort;
	state.transitions = state.transitions.filter(transition => {
		if (transition.effort === active) return false;
		active = transition.effort;
		return true;
	});
}

/**
 * Discard the baseline when the request no longer continues the conversation
 * it was captured for: a wire history that shrank or was rewritten under a
 * recorded transition or the base anchor (compaction, branch switch, `/clear`).
 * The next request re-baselines from its own effort, which is what the API
 * asks for after compaction anyway.
 */
function syncOpenAIEffortControlState(state: OpenAIEffortControlState<string>, input: readonly AnchorableItem[]): void {
	const anchors = state.baseAnchor ? [state.baseAnchor, ...state.transitions] : state.transitions;
	for (const anchor of anchors) {
		if (anchor.index > input.length || anchor.anchor !== effortControlAnchor(input, anchor.index)) {
			resetOpenAIEffortControlState(state);
			return;
		}
	}
}

/**
 * Pin the request-level effort to the session baseline and splice pending
 * `configuration_update` items into `input` (mutated in place).
 *
 * `input` is the freshly built transcript for this request, without any
 * `configuration_update` items. `requested` is the wire effort the caller
 * would otherwise send at the request level. `minimized` replaces it once a
 * baseline exists, where the change rides an update and keeps the cached
 * prefix; a request that sets the baseline runs at `requested`. Returns the
 * effort to send at the request level (the baseline).
 *
 * Without `updates` (an endpoint that takes no `configuration_update` item, for
 * a model whose prefix binds the request-level effort) a change waits: every
 * request sends the baseline until the history is rewritten under its base
 * anchor, and the next request re-baselines at its own effort.
 */
export function planStableOpenAIEffort<TItem extends AnchorableItem, TEffort extends string>(
	state: OpenAIEffortControlState<TEffort>,
	input: Array<TItem | ConfigurationUpdateItem>,
	requested: TEffort,
	minimized?: TEffort,
	updates = true,
): TEffort {
	syncOpenAIEffortControlState(state, input);
	const effectiveRequested = state.fallbackEfforts?.[requested] ?? requested;
	const effectiveMinimized = minimized !== undefined ? (state.fallbackEfforts?.[minimized] ?? minimized) : undefined;
	if (state.baseEffort === undefined) {
		state.baseEffort = effectiveRequested;
		state.currentEffort = effectiveRequested;
		if (!updates) state.baseAnchor = { index: input.length, anchor: effortControlAnchor(input, input.length) };
		return effectiveRequested;
	}
	if (!updates) return state.baseEffort;
	const effort = effectiveMinimized ?? effectiveRequested;
	if (state.currentEffort !== effort) {
		const last = input[input.length - 1];
		const index = last && "role" in last && last.role === "user" ? input.length - 1 : input.length;
		const existing = state.transitions.find(transition => transition.index === index);
		if (existing) {
			existing.effort = effort;
		} else {
			state.transitions.push({ index, anchor: effortControlAnchor(input, index), effort });
		}
		// A change back to the effort already in force at that position is a
		// no-op on the wire; drop it rather than send a redundant item.
		let preceding = state.baseEffort;
		let precedingIndex = -1;
		for (const transition of state.transitions) {
			if (transition.index < index && transition.index > precedingIndex) {
				preceding = transition.effort;
				precedingIndex = transition.index;
			}
		}
		if (effort === preceding) {
			state.transitions = state.transitions.filter(transition => transition.index !== index);
		}
		state.currentEffort = effort;
	}
	// Splice in ascending order so each insertion offsets only the ones after it.
	state.transitions.sort((a, b) => a.index - b.index);
	let offset = 0;
	for (const transition of state.transitions) {
		input.splice(transition.index + offset, 0, {
			type: "configuration_update",
			reasoning: { effort: transition.effort },
		});
		offset++;
	}
	return state.baseEffort;
}
