import { type FileDiagnosticsResult, hasUnverifiedDiagnostics } from "@oh-my-pi/pi-tui/tools/lsp";
import type { DeferredDiagnosticsEntry, ToolSession } from "../tools";
import { getDiagnosticsLedger } from "./diagnostics-ledger";
import type { WritethroughDeferredHandle } from "./writethrough";
import { cfgLspDiagnosticsDeduplicate } from "./settings";

interface DeferredState {
	pending: Map<string, AbortController>;
	versions: Map<string, number>;
	/** Per path, the highest mutation version whose automatic work a verified explicit refresh superseded. */
	superseded: Map<string, number>;
	disposed: boolean;
	generation: number;
	removeSessionChangeCallback?: () => void;
}

// Edit and Write share ownership for a session/target, including supersession
// while a fetch is still in its inline window.
const states = new WeakMap<ToolSession, DeferredState>();

/** Cancel pending fetches and invalidate already-queued diagnostics for this session. */
export function cancelDeferredDiagnostics(session: ToolSession): void {
	const state = states.get(session);
	if (!state) return;
	state.generation++;
	for (const controller of state.pending.values()) controller.abort(new Error("Session closed"));
	state.pending.clear();
}

export function disposeDeferredDiagnostics(session: ToolSession): void {
	const state = states.get(session);
	if (!state || state.disposed) return;
	state.disposed = true;
	state.removeSessionChangeCallback?.();
	state.removeSessionChangeCallback = undefined;
	cancelDeferredDiagnostics(session);
}

/** The mutation version of `path` that delivery checks automatic reports against. */
export function deferredDiagnosticsVersion(session: ToolSession, path: string): number {
	return session.getFileMutationVersion?.(path) ?? states.get(session)?.versions.get(path) ?? 0;
}

/**
 * Record a fully verified explicit refresh of `path`. `startVersion` is
 * {@link deferredDiagnosticsVersion} before the refresh began, and `verified` is the report it
 * showed. The ledger takes that report, and automatic work registered up to `startVersion` becomes
 * stale. A write since then may report newer state, so a moved version changes nothing. The
 * mutation version itself does not move: an overlapping explicit refresh of the unchanged file
 * still records the report it shows.
 */
export function supersedeDeferredDiagnostics(
	session: ToolSession,
	path: string,
	startVersion: number,
	verified: FileDiagnosticsResult,
): void {
	if (deferredDiagnosticsVersion(session, path) !== startVersion) return;
	if (cfgLspDiagnosticsDeduplicate.get(session.settings)) getDiagnosticsLedger(session).reduce(path, verified);
	const state = states.get(session);
	if (!state) return;
	state.superseded.set(path, Math.max(state.superseded.get(path) ?? 0, startVersion));
}

export class DeferredDiagnostics {
	readonly #state: DeferredState;

	constructor(private readonly session: ToolSession) {
		let state = states.get(session);
		if (!state) {
			state = { pending: new Map(), versions: new Map(), superseded: new Map(), disposed: false, generation: 0 };
			states.set(session, state);
			session.registerDisposeCallback?.(() => disposeDeferredDiagnostics(session));
			const remove = session.registerSessionChangeCallback?.(() => cancelDeferredDiagnostics(session));
			if (typeof remove === "function") state.removeSessionChangeCallback = remove;
		}
		this.#state = state;
	}

	begin(path: string): WritethroughDeferredHandle {
		this.#state.pending.get(path)?.abort(new Error("Superseded by a newer mutation"));
		const controller = new AbortController();
		this.#state.pending.set(path, controller);
		const mutationVersion = this.session.bumpFileMutationVersion?.(path) ?? (this.#state.versions.get(path) ?? 0) + 1;
		if (!this.session.getFileMutationVersion) this.#state.versions.set(path, mutationVersion);
		const generation = this.#state.generation;
		const complete = () => {
			if (this.#state.pending.get(path) === controller) this.#state.pending.delete(path);
		};
		return {
			onDeferredDiagnostics: diagnostics => {
				complete();
				this.#inject(path, diagnostics, mutationVersion, generation);
			},
			signal: controller.signal,
			finalize: pending => {
				if (!pending) complete();
			},
		};
	}

	#inject(path: string, diagnostics: FileDiagnosticsResult, mutationVersion: number, generation: number): void {
		// Check BEFORE the ledger: stale findings must not suppress the next
		// mutation's report, nor clear its newer findings or failure.
		if (this.session.lspSession?.signal.aborted || this.#isStale(path, mutationVersion, generation)) return;
		const deduplicate = cfgLspDiagnosticsDeduplicate.get(this.session.settings);
		const effective = deduplicate ? getDiagnosticsLedger(this.session).reduce(path, diagnostics) : diagnostics;
		if (deduplicate && effective.messages.length === 0 && !hasUnverifiedDiagnostics(effective)) return;
		const entry: DeferredDiagnosticsEntry = {
			path,
			summary: effective.summary,
			messages: effective.messages,
			errored: effective.errored,
			unreported: effective.unreported,
			incomplete: effective.incomplete,
			isStale: () => this.#isStale(path, mutationVersion, generation),
		};
		this.session.queueDeferredDiagnostics?.(entry);
	}

	#isStale(path: string, mutationVersion: number, generation: number): boolean {
		return (
			this.#state.disposed ||
			this.#state.generation !== generation ||
			deferredDiagnosticsVersion(this.session, path) !== mutationVersion ||
			mutationVersion <= (this.#state.superseded.get(path) ?? 0)
		);
	}
}
