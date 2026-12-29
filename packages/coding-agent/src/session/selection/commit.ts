/**
 * A selection's commit (INFRA-3570 design section 1, "Commit"): one synchronous function. It validates the prepared
 * selection against the session as it stands, then, past the point of no return, writes every prepared value as a
 * plain assignment with the journal's and the settings' observers held and the session's events queued, and drains
 * them: the journal observers, the settings listeners, then one `model_changed` and one `thinking_level_changed`.
 * Nothing here awaits, schedules or keeps a writer: lint rule `omp/selection-commit-sync` holds this file to that.
 */
import type { AgentMessage, AgentRouteCommit } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { isSameServingRoute } from "../../config/model-resolver";
import type { AgentSessionEvent } from "../agent-session-events";
import type { CommitPointHost, RouteReports, TransitionSteps } from "./commit-point";
import { type DependencyChange, dependencyChanges } from "./dependencies";
import { effortFor } from "./prepare";
import type {
	CommittedRoute,
	PreparedSelection,
	PublishedSelection,
	SelectionDependencies,
	SelectionRecordDraft,
	Ticket,
} from "./types";
import { appendSelectionRecords, type SelectionWriters, writeSelectionSettings } from "./writers";

/** The open transition hold, as a selection committed during it writes to it. */
export interface HeldForCommit {
	/** The conversation found, rebuilt for the committed route, becomes the one readers are given. */
	replaceFound(messages: readonly AgentMessage[]): void;
	/** The committed selection's records, owed to the hold: written when it publishes or restores. */
	oweSelection(generation: number, records: SelectionRecordDraft): void;
	/**
	 * The selection a rollback keeps: the committed route with the model it requested (`model`, a selection that named
	 * one) and the effort it runs at (`effort`, a selection that chose or fitted one).
	 */
	keepRoute(route: Model | undefined, kept: { readonly model: boolean; readonly effort: boolean }): void;
	/** The selection readers are given while the hold is held, which only a selection commit moves. */
	published(): PublishedSelection;
}

/** What a commit reads and moves of its commit point. */
export interface CommitTarget {
	readonly host: CommitPointHost;
	readonly writers: SelectionWriters;
	readonly reports: RouteReports;
	readonly hold: HeldForCommit | undefined;
	/** The values `prepared`'s key holds, read now. */
	current(prepared: PreparedSelection): SelectionDependencies;
	/** Whether a decided choice's ticket still names the current selection generation. */
	basisHolds(ticket: Ticket): boolean;
	/** Moves the selection generation, and the explicit one for an explicit choice; returns the new selection one. */
	advance(explicit: boolean): number;
	/** Moves the conversation generation: a context was installed. */
	contextInstalled(): void;
	/** Publishes the committed selection ({@link PublishedSelection}). */
	publish(selection: PublishedSelection): void;
}

/** Why a prepared choice cannot commit as it was prepared: a captured value that changed, or a deadline that passed. */
export type PassCause = DependencyChange | { readonly kind: "deadline" };

export type Validation =
	| { readonly kind: "valid" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "superseded" }
	/** Prepare again, for `change`: the cause of the next pass. */
	| { readonly kind: "changed"; readonly change: PassCause };

/**
 * What a decided choice prepares again for, while the selection generation it was decided against is still current
 * (the owner's decision of 2026-12-28, design section 1 "Commit" step 1): a captured journal revision that moved, or
 * the route's validity deadline that passed. Any other cause, a newer selection generation first, answers `superseded`.
 */
function decidedChoicePreparesAgain(cause: PassCause): boolean {
	return cause.kind === "journal" || cause.kind === "deadline";
}

/**
 * Step 1: the caller's `cancel` is false; a decided choice's basis is the current selection generation; every captured
 * dependency value is unchanged; the clock is before the route's validity deadline. A cancel answers `cancelled`. Each
 * other failed check is a cause: a named choice prepares again for any cause; a decided choice prepares again only
 * when every cause is a journal revision or the deadline ({@link decidedChoicePreparesAgain}), and answers
 * `superseded` otherwise, the selection generation it was decided against having moved included.
 */
export function validate(
	prepared: PreparedSelection,
	current: SelectionDependencies,
	basisHolds: (ticket: Ticket) => boolean,
): Validation {
	const { intent, dependencies } = prepared;
	if (intent.cancel?.()) return { kind: "cancelled" };
	const causes: PassCause[] = [];
	// A decided choice's basis: the selection generation it was decided against.
	if (intent.basis !== undefined && !basisHolds(intent.basis)) causes.push({ kind: "selectionGeneration" });
	causes.push(...dependencyChanges(dependencies, current));
	if (!(Date.now() < dependencies.validUntilMs)) causes.push({ kind: "deadline" });
	const [cause] = causes;
	if (cause === undefined) return { kind: "valid" };
	if (intent.basis !== undefined && !causes.every(decidedChoicePreparesAgain)) return { kind: "superseded" };
	return { kind: "changed", change: cause };
}

export type CommitResult =
	| {
			readonly kind: "committed";
			readonly generation: number;
			readonly route: CommittedRoute;
			readonly owed?: "hold";
			/** The route the agent held before the commit, and the one it holds after. */
			readonly from: Model | undefined;
			readonly to: Model | undefined;
	  }
	| Exclude<Validation, { kind: "valid" }>;

/**
 * Commit `prepared` (design section 1, "Commit", steps 1-4): validate; mark the point of no return on `steps`; write
 * every prepared value with the observers held; drain them. A step that throws past the point of no return is a
 * failure after the commit, kept in `steps`, never a rollback. Steps 5 on (`steps.run`/`wait`) are the caller's.
 */
export function commitSelection(
	target: CommitTarget,
	prepared: PreparedSelection,
	steps: TransitionSteps,
): CommitResult {
	const verdict = validate(prepared, target.current(prepared), ticket => target.basisHolds(ticket));
	if (verdict.kind !== "valid") return verdict;
	const { host, writers, hold } = target;
	steps.commit();

	const from: Model | undefined = host.agent.state.model;
	const requestedBefore = writers.requested.model;
	const effortBefore = host.agent.state.thinkingLevel;
	const configuredBefore = writers.effortState.configured;
	const events: AgentSessionEvent[] = [];
	const settingsHold = host.settings.holdChangeListeners();
	const journalHold = host.sessionManager.holdEntryNotifications();
	let generation = 0;
	try {
		const { requested, route, deferred } = prepared;
		if (requested) {
			steps.run(() => {
				writers.requested.set(requested.model, requested.apiChosen);
				writers.requested.setRoutePending(deferred !== undefined);
				// The session's routing state follows the requested model: a chosen model is no fallback.
				host.requestedModelChanged?.(host.agent.state.isStreaming);
			});
		}
		const installs = route !== undefined && deferred === undefined;
		if (installs) steps.run(() => writers.installPrepared(route));
		steps.run(() => {
			const effort = prepared.effort;
			if (effort !== "keep") {
				const choice = prepared.intent.effort;
				if (choice?.kind === "snapshot") writers.effortState.restore(choice.snapshot);
				else writers.effortState.choose(effort.configured, effort.disableReasoning ? "off" : effort.level);
				if (installs) writers.setRouteEffort(effort.level, effort.disableReasoning);
				if (route !== undefined) return;
				// A choice of effort alone, fitted to the requested model: the agent takes it on that model's route. On
				// another route, the level fitted to it, while no run is in flight there: a run keeps the effort it was
				// admitted at, and the next run's route hook applies the session's level.
				const serving: Model | undefined = host.agent.state.model;
				const requestedModel = writers.requested.model;
				if (!serving || !requestedModel || isSameServingRoute(serving, requestedModel)) {
					writers.setRouteEffort(effort.level, effort.disableReasoning);
				} else if (!host.agent.state.isStreaming) {
					const fitted = effortFor(effort.configured, serving, host.effortCeiling?.());
					writers.setRouteEffort(fitted.level, fitted.disableReasoning);
				}
				return;
			}
			// A choice that keeps its effort: the configured selector, fitted here to the route the commit installed.
			const configured = writers.effortState.configured;
			if (!installs || configured === undefined) return;
			const fitted = effortFor(configured, host.agent.state.model, host.effortCeiling?.());
			writers.effortState.write({ thinkingLevel: fitted.disableReasoning ? "off" : fitted.level });
			writers.setRouteEffort(fitted.level, fitted.disableReasoning);
		});
		const context = hold ? prepared.contexts.staged : prepared.contexts.live;
		if (installs && context) {
			steps.run(() => {
				writers.installContext(context);
				host.sessionManager.adoptColdCutModel(context.route);
				target.contextInstalled();
			});
		}
		const found = prepared.contexts.found;
		if (hold && found) steps.run(() => hold.replaceFound(found.messages));
		if (!hold) steps.run(() => appendSelectionRecords(writers.records, prepared.records));
		steps.run(() => writeSelectionSettings(host.settings, writers.settings, prepared.settings));
		// An explicit choice ends the prewalk hand-off: after the route install, never before it.
		if (prepared.releasesHandoff) steps.run(() => writers.releaseHandoff());
		generation = target.advance(prepared.intent.selection !== "automatic");
		// During a hold, a selection that names no model publishes no model: the model readers are given stays the one
		// last published, never a route or a requested model a transition's staged adoption wrote.
		const shown = hold && !requested ? hold.published() : undefined;
		if (hold) {
			const owed = prepared.records;
			const keptEffort = prepared.effort !== "keep" || installs;
			steps.run(() => {
				hold.oweSelection(generation, owed);
				hold.keepRoute(host.agent.state.model, { model: requested !== undefined, effort: keptEffort });
			});
		}
		target.publish({
			requestedModel: shown ? shown.requestedModel : writers.requested.model,
			route: shown ? shown.route : installs ? host.agent.state.model : (route?.resolved ?? host.agent.state.model),
			effort: host.agent.state.thinkingLevel,
			configured: writers.effortState.configured,
			generation,
		});
		const served: Model | undefined = host.agent.state.model;
		const modelMoved =
			requestedBefore !== writers.requested.model ||
			(from === undefined) !== (served === undefined) ||
			(from !== undefined && served !== undefined && !isSameServingRoute(from, served));
		if (modelMoved) events.push({ type: "model_changed" });
		const configured = writers.effortState.configured;
		if (effortBefore !== host.agent.state.thinkingLevel || configuredBefore !== configured) {
			const thinkingLevel = writers.effortState.fields.thinkingLevel;
			events.push({
				type: "thinking_level_changed",
				thinkingLevel,
				...(configured !== thinkingLevel ? { configured } : {}),
			});
		}
	} finally {
		// Step 4, the drain: the journal's observers, then the settings listeners, then the session's events.
		steps.run(() => journalHold[Symbol.dispose]());
		steps.run(() => settingsHold[Symbol.dispose]());
	}
	for (const event of events) steps.run(() => host.emit(event));

	const to: Model | undefined = host.agent.state.model;
	target.reports.supersedeBefore(generation);
	let committed: CommittedRoute;
	if (prepared.route && prepared.deferred) {
		committed = {
			deferred: prepared.deferred,
			predicted: prepared.route.resolved,
			installed: target.reports.report(generation),
		};
	} else {
		committed = { installed: to };
		if (to) target.reports.settle(generation, { kind: "installed", route: to, kept: prepared.route === undefined });
	}
	return { kind: "committed", generation, route: committed, ...(hold ? { owed: "hold" } : {}), from, to };
}

/**
 * The run's route commit (design section 3b, step 4): sync, validated against the generation the run serves, the
 * journal revisions, the view inputs' revision and the route's deadline, then a plain install of each prepared value
 * that differs from the installed one. Wired in phase P6c; until then it refuses.
 */
export function commitRoute(
	_target: CommitTarget,
	_prepared: PreparedSelection,
	_run: { readonly model: Model; readonly signal: AbortSignal },
): AgentRouteCommit {
	throw new Error("The run's route commit is not wired yet (INFRA-3570 phase P6c)");
}
