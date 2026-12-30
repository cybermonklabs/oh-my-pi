import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionManager } from "./session-manager";

type SelectionOwner = Pick<SessionManager, "getJournalIdentity" | "getSessionId">;
type InputSelections = { selections: Map<object, AbortController>; pending: Set<Promise<void>> };

export interface InputLifetime {
	readonly session: SelectionOwner;
	readonly signal: AbortSignal;
	readonly dispatched: boolean;
	readonly selectionPending: Promise<void> | undefined;
	markDispatched(): void;
	isCurrent(): boolean;
	ownsJournal(): boolean;
	waitForSelection(): Promise<void>;
	bindReplayResult(message: object): void;
}

const selectionsBySession = new WeakMap<SelectionOwner, InputSelections>();
const lifetimes = new WeakMap<object, InputLifetime>();
const inputRun = new AsyncLocalStorage<InputLifetime | undefined>();

export function runWithInputLifetime<T>(lifetime: InputLifetime | undefined, run: () => T): T {
	return inputRun.run(lifetime, run);
}

export function currentInputLifetime(session: SelectionOwner): InputLifetime | undefined {
	const lifetime = inputRun.getStore();
	return lifetime?.session === session ? lifetime : undefined;
}

function selectionsFor(session: SelectionOwner): InputSelections {
	let state = selectionsBySession.get(session);
	if (!state) {
		state = { selections: new Map(), pending: new Set() };
		selectionsBySession.set(session, state);
	}
	return state;
}

/** Bind a submission before it waits, while its journal still owns the input. */
export function captureInputLifetime(session: SelectionOwner, stillWanted: () => boolean = () => true): InputLifetime {
	const state = selectionsFor(session);
	const journal = session.getJournalIdentity();
	const id = session.getSessionId();
	let controller = state.selections.get(journal);
	if (!controller) {
		controller = new AbortController();
		state.selections.set(journal, controller);
	}
	const { signal } = controller;
	let dispatched = false;
	const ownsJournal = () =>
		!signal.aborted && session.getJournalIdentity() === journal && session.getSessionId() === id;
	const lifetime: InputLifetime = {
		session,
		signal,
		get dispatched() {
			return dispatched;
		},
		get selectionPending() {
			return state.pending.size > 0 ? Promise.race(state.pending) : undefined;
		},
		markDispatched: () => {
			dispatched = true;
		},
		bindReplayResult: message => {
			bindInputLifetime(message, lifetime);
		},
		isCurrent: () => state.pending.size === 0 && ownsJournal() && stillWanted(),
		ownsJournal,
		async waitForSelection() {
			while (state.pending.size > 0) {
				await Promise.race(state.pending);
			}
		},
	};
	return lifetime;
}

/** Suspend input effects until the selected journal commits or rolls back. */
export function beginInputSelectionChange(session: SelectionOwner): Disposable & { settle(): void } {
	const state = selectionsFor(session);
	const { promise, resolve } = Promise.withResolvers<void>();
	state.pending.add(promise);
	const settle = () => {
		if (!state.pending.delete(promise)) return;
		if (state.pending.size === 0) {
			const journal = session.getJournalIdentity();
			for (const [candidate, controller] of state.selections) {
				if (candidate === journal) continue;
				state.selections.delete(candidate);
				controller.abort();
			}
		}
		resolve();
	};
	return { settle, [Symbol.dispose]: settle };
}

/** Carry an internal binding on the existing options or message without changing its shape. */
export function bindInputLifetime<T extends object>(owner: T, lifetime: InputLifetime | undefined): T {
	if (lifetime) lifetimes.set(owner, lifetime);
	return owner;
}

export function inputLifetimeFor(owner: object | undefined): InputLifetime | undefined {
	return owner && lifetimes.get(owner);
}
