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
import { compactionSummaryEntry } from "../compaction-summary-entry";
import type { CommitPointHost, RouteReports, TransitionSteps } from "./commit-point";
import { type DependencyChange, dependencyChanges } from "./dependencies";
import { effortFor } from "./prepare";
import type { PreparedRoute, RouteHost } from "./route-prepare";
import type {
	CommittedRoute,
	PreparedSelection,
	PublishedSelection,
	RouteContext,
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
	current(prepared: { readonly dependencies: SelectionDependencies }): SelectionDependencies;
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
				// The route installed runs at its chain entry's own level when it names one (a fallback's `:high`).
				const routeEffort = prepared.routeEffort ?? effort;
				if (installs) writers.setRouteEffort(routeEffort.level, routeEffort.disableReasoning);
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
			const routeEffort = prepared.routeEffort ?? fitted;
			writers.setRouteEffort(routeEffort.level, routeEffort.disableReasoning);
		});
		const context = hold ? prepared.contexts.staged : prepared.contexts.live;
		if (installs && context) {
			steps.run(() => {
				// A selection in this conversation keeps the archive summaries the agent holds; what a hold stages is the
				// target's context whole.
				writers.installContext(hold ? context : keepInstalledSummaries(context, host.agent.state.messages));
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
 * A route's commit (design section 3b, step 4), for the run's route hook and for the idle preflight alike: sync. It
 * validates the prepared route against the selection generation it was prepared at, the journal revision its context
 * was built from, the view inputs' revision its surface was prepared at, the route inputs and the route's deadline; a
 * change answers `retry`, with nothing written, and the caller prepares again. Past that point, with the journal's
 * observers held, it installs every prepared value that differs from the installed one: the route, its effort and
 * reasoning flag, the context built for it and its request surface. Then the drain: the provider state follows the
 * switch, one `model_changed` (after the context install, so a subscriber reads route, effort and context together),
 * the generation's route report settles (`installed`, `kept` when the route stays), the session's steps after a route
 * commit, and the derived view's rebuild for the generation. A kept route with another effort is an effort-only
 * commit; a kept route whose effort is the installed one writes nothing, and still settles its report.
 */
export function commitRoute(target: CommitTarget, prepared: PreparedRoute, route: RouteHost): AgentRouteCommit {
	const { host, writers, reports } = target;
	const { generation, effort } = prepared;
	// The run's signal aborted while its router answered: the run ends at its first boundary on the route it holds.
	if (prepared.aborted) return { kind: "kept" };
	const changed = dependencyChanges(prepared.dependencies, target.current(prepared));
	if (changed.length > 0 || !(Date.now() < prepared.dependencies.validUntilMs)) return { kind: "retry" };

	// The idle preflight serves the requested model's route between runs: a selection made during a run waits for no
	// second preflight once this one commits, whether it moved the route or kept it.
	if (prepared.source === "idle") writers.requested.setRoutePending(false);
	const from: Model | undefined = host.agent.state.model;
	const { thinkingLevel, disableReasoning } = host.agent.state;
	const effortMoves = thinkingLevel !== effort.level || (disableReasoning === true) !== effort.disableReasoning;
	if (prepared.kept) {
		if (effortMoves) writers.setRouteEffort(effort.level, effort.disableReasoning);
		const kept = from ?? prepared.route.resolved;
		if (target.hold && effortMoves) target.publish(liveSelection(target, generation));
		reports.settle(generation, { kind: "installed", route: kept, kept: true });
		route.routeCommitted({
			from,
			to: kept,
			kept: true,
			toRequested: prepared.toRequested,
			surfaceKept: () => true,
			passedOver: prepared.passedOver,
			source: prepared.source,
		});
		return { kind: "kept" };
	}
	const context = prepared.context;
	if (!context) throw new Error("A route that is not kept commits with the context prepared for it");
	// What the request surface is before the install: a refusal credit holds only while the route keeps it.
	const surfaceKept = route.captureSurface();
	const journalHold = host.sessionManager.holdEntryNotifications();
	try {
		writers.installPrepared(prepared.route);
		if (effortMoves) writers.setRouteEffort(effort.level, effort.disableReasoning);
		// A hop keeps the Model line of the route the requests left, recorded with the route write.
		if (!prepared.toRequested) route.keepModelLineForHop(from);
		writers.installContext(context);
		host.sessionManager.adoptColdCutModel(context.route);
		target.contextInstalled();
		prepared.view?.install();
	} finally {
		// The drain: the journal's observers first, then the session's events.
		journalHold[Symbol.dispose]();
	}
	const to: Model = host.agent.state.model ?? prepared.route.resolved;
	if (from) host.closeProviderSessionsForSwitch(from, to);
	if (target.hold) target.publish(liveSelection(target, generation));
	// After the context install: a `model_changed` subscriber reads the route, its effort and its context together.
	route.routeChanged();
	reports.settle(generation, { kind: "installed", route: to, kept: false });
	route.routeCommitted({
		from,
		to,
		kept: false,
		toRequested: prepared.toRequested,
		surfaceKept,
		passedOver: prepared.passedOver,
		source: prepared.source,
	});
	host.derivedView().begin(generation);
	return { kind: "installed", model: to, history: [...context.messages] };
}

/** The selection the session holds now, at `generation`, as a commit publishes it. */
function liveSelection(target: CommitTarget, generation: number): PublishedSelection {
	const { agent } = target.host;
	return {
		requestedModel: target.writers.requested.model,
		route: agent.state.model,
		effort: agent.state.thinkingLevel,
		configured: target.writers.effortState.configured,
		generation,
	};
}

/**
 * `context` as a selection in one conversation installs it: a compaction summary the agent already holds for the same
 * compaction entry, of the same journal and the same archive, stays the message the agent holds. The agent keeps the
 * archive it was built with, and each request caps its frames for the model it goes to; every other message is the
 * journal's, as `context` built it for its route (design section 3b, step 4: the commit installs a prepared value only
 * where it differs from the installed one). A summary of another compaction (a route that reads another one) is the
 * one `context` built, at its route's frame budget.
 */
function keepInstalledSummaries(context: RouteContext, installed: readonly AgentMessage[]): RouteContext {
	const held = installed.flatMap(message => {
		if (message.role !== "compactionSummary") return [];
		const link = compactionSummaryEntry(message);
		return link ? [{ link, message }] : [];
	});
	if (held.length === 0) return context;
	let kept = false;
	const messages = context.messages.map(message => {
		if (message.role !== "compactionSummary") return message;
		const link = compactionSummaryEntry(message);
		if (!link) return message;
		const same = held.find(
			candidate =>
				candidate.link.journal === link.journal &&
				candidate.link.entryId === link.entryId &&
				candidate.link.archive === link.archive,
		);
		if (!same) return message;
		kept = true;
		return same.message;
	});
	return kept ? { ...context, messages } : context;
}
