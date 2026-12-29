/**
 * A session's one commit point for model selections and session transitions (INFRA-3570 design sections 1-3). Every
 * selection is an intent ({@link SessionCommitPoint.select}): prepared (async, no visible writes), then committed in
 * one synchronous step (`commit.ts`). A transition holds the session's conversation through it
 * ({@link SessionCommitPoint.openHold}), and its post-commit steps run in {@link TransitionSteps}.
 */
import type { Agent, AgentMessage, AgentSessionRouteHook } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Effort, Model } from "@oh-my-pi/pi-ai";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { AgentSessionEvent } from "../agent-session-events";
import type { ThinkingSnapshot } from "../model-controls";
import type { RouteCandidate } from "../model-router";
import type { SessionManager, SessionManagerStateSnapshot } from "../session-manager";
import {
	type CommitTarget,
	commitRoute,
	commitSelection,
	type HeldForCommit,
	type PassCause,
	validate,
	type Validation,
} from "./commit";
import { ConversationEdits } from "./conversation";
import { captureDependencies } from "./dependencies";
import {
	type PrepareInputs,
	prepareRestoreNow,
	prepareSelection,
	prepareSelectionNow,
	readSnapshotRouteContext,
} from "./prepare";
import {
	type PreparedRoute,
	prepareRoute,
	prepareServedRoute,
	type RouteHost,
	type RoutePrepareInputs,
} from "./route-prepare";
import { PublishedSelectionCell } from "./snapshot";
import { mintTicket, ticketMatches } from "./ticket";
import type {
	EffortResolution,
	JournalRevision,
	PreparedSelection,
	PublishedSelection,
	RouteContext,
	RouteReport,
	SelectionDependencies,
	SelectionIntent,
	SelectionOutcome,
	SelectionRecordDraft,
	Ticket,
} from "./types";
import type { ViewSync } from "./view-sync";
import { appendSelectionRecords, type SelectionWriters, writeSelectionSettings } from "./writers";

/** What a session gives its commit point: the state a selection reads and the steps after its commit. */
export interface CommitPointHost {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	readonly modelRegistry: ModelRegistry;
	readonly settings: Settings;
	emit(event: AgentSessionEvent): void;
	/** A sync read-only build: `readRouteContext` (`prepare.ts`) over the destination's journal. */
	buildRouteContext(route: Model, from: "live" | "staged" | "found"): RouteContext;
	/** `sessionManager.withHistory(...)` for the history `models` need. */
	loadHistoryFor(models: readonly Model[]): Promise<void>;
	/** The route a run would most likely take for `requested` (`ModelRouter.chooseNow`). */
	likelyRoute(requested: Model): RouteCandidate | undefined;
	/** The candidates that choice reads, in order: their cooldowns bound how long the choice holds. */
	routeCandidates(requested: Model): readonly RouteCandidate[];
	/** A model return is pending: a route install waits for the run that returns to the requested model. */
	pendingModelReturn(): boolean;
	/** A post-commit step. */
	closeProviderSessionsForSwitch(from: Model, to: Model): void;
	/** Writes a rebuilt eval state no entry records yet (a transition's owed record). */
	persistEvalStateTail(message: AgentMessage): void;
	derivedView(): ViewSync;
	/**
	 * Counts one committed transition: the session's transition generation moves, so a request ticket issued before it
	 * is refused at its send. A transition hold calls it when it publishes (before its install) and when it rolls back
	 * a conversation it had published. A selection commit does not call it: a selection keeps the conversation (its
	 * journal, leaf and branch), so a request built before it, a run's model call among them, is still sent.
	 */
	countTransitionCommit(): void;
	/**
	 * The session's own part of a transition hold that opens now ({@link HoldSession}), asked before the hold takes its
	 * checkpoint.
	 */
	openHoldSession(): HoldSession;
	/** The session's effort ceiling (a task spawn's `task.maxEffort`): a selection's effort fits under it. */
	effortCeiling?(): Effort | undefined;
	/**
	 * In the commit's step, when a selection writes the requested model: the session's routing state follows it (a
	 * chosen model is no fallback; a run in flight, `streaming`, keeps the route its hook chose).
	 */
	requestedModelChanged?(streaming: boolean): void;
	/**
	 * The revision of the view's inputs as it stands now (`SessionTools.viewInputsRevision`): a route commit compares it
	 * with the revision its request surface was prepared at. A host without a view answers none, and a prepared
	 * surface's revision then counts as moved.
	 */
	viewInputsRevision?(): number;
}

/**
 * What a session keeps, publishes and puts back beside the conversation a transition hold keeps for it: its binding
 * (the journal it publishes with its messages), its stale-context mark and its provider session id. Each member runs
 * in the hold's own synchronous step.
 */
export interface HoldSession {
	/**
	 * The session's part of a rollback, after the checkpoint's manager state came back (`managerRestored`) or stayed
	 * (an exclusive stop's refusal). False when the session was disposed meanwhile: the agent then takes nothing back.
	 */
	putBack(managerRestored: boolean): boolean;
	/** In the publish step, after its install: the session publishes its binding. Returns what its observers threw. */
	published(kind: "conversation" | "path" | "found"): readonly unknown[];
	/** After a rollback; `republished` when the hold had published: the conversation found is published again. */
	restored(republished: boolean): void;
	/** The hold ended, released by its transition: a journal move it held is published now. */
	ended(): void;
}

/**
 * The steps of a session transition around its commit ({@link commit}). Before the commit a step is a plain call: its
 * failure is the transition's, which rolls back or rejects. After it, each step runs even when one before it threw:
 * the transition committed, so a failure is kept in {@link failures} and reported beside the commit, never thrown,
 * since a rejection tells the caller the session stayed where it was.
 */
export class TransitionSteps {
	#committed = false;
	readonly failures: unknown[] = [];
	readonly #onCommit: () => void;

	/** `onCommit` hears the commit once: the session counts it, and a request built before it is refused at its send. */
	constructor(onCommit: () => void) {
		this.#onCommit = onCommit;
	}

	get committed(): boolean {
		return this.#committed;
	}

	commit(): void {
		if (this.#committed) return;
		this.#committed = true;
		this.#onCommit();
	}

	run(step: () => void): void {
		if (!this.#committed) return step();
		try {
			step();
		} catch (error) {
			this.failures.push(error);
		}
	}

	async wait(step: () => Promise<unknown> | undefined): Promise<void> {
		if (!this.#committed) {
			await step();
			return;
		}
		try {
			await step();
		} catch (error) {
			this.failures.push(error);
		}
	}

	/** Keep `error`, a failure after the commit that a step reported without throwing it ({@link run} keeps a thrown one). */
	failed(error: unknown): void {
		this.failures.push(error);
	}
}

/**
 * What a switch or reload decided to record in the journal it moves to, written only once it committed: a switch
 * that rolls back leaves that journal as it found it, byte for byte.
 */
export interface OwedSwitchRecords {
	/** The model an explicit `model` option put in place of the target's saved one (`provider/id`). */
	modelChange?: string;
	/** The abort of the turn a stopped process left open, which the agent already holds. */
	interruptedTurnAbort?: AssistantMessage;
	/** The agent's last message when the context was installed: a rebuilt eval state that no entry records yet. */
	evalStateTail?: AgentMessage;
}

/**
 * Each selection generation's route report (design section 1, "Outcome"): the answer an action that needs the served
 * route waits for. A report settles exactly once, by the first of its settlements; a later one is ignored.
 */
export class RouteReports {
	readonly #onSettle: ((generation: number, report: RouteReport) => void) | undefined;
	readonly #entries = new Map<
		number,
		{
			readonly promise: Promise<RouteReport>;
			readonly resolve: (report: RouteReport) => void;
			settled?: RouteReport;
		}
	>();

	/** @param onSettle Hears each settlement once, as it settles (the session's `route_report` event). */
	constructor(onSettle?: (generation: number, report: RouteReport) => void) {
		this.#onSettle = onSettle;
	}

	#entry(generation: number) {
		let entry = this.#entries.get(generation);
		if (!entry) {
			const { promise, resolve } = Promise.withResolvers<RouteReport>();
			entry = { promise, resolve };
			this.#entries.set(generation, entry);
		}
		return entry;
	}

	/** The report of `generation`: settled, or pending until its first settlement. */
	report(generation: number): Promise<RouteReport> {
		return this.#entry(generation).promise;
	}

	/** The report `generation` settled with; undefined while it is pending or was never asked for. */
	settled(generation: number): RouteReport | undefined {
		return this.#entries.get(generation)?.settled;
	}

	/** Settles `generation`'s report with `report`; false, and nothing changes, when it was settled before. */
	settle(generation: number, report: RouteReport): boolean {
		const entry = this.#entry(generation);
		if (entry.settled) return false;
		entry.settled = report;
		entry.resolve(report);
		// A settled report of an older generation is not asked for again: a newer selection answers it.
		for (const [older, kept] of this.#entries) if (older < generation && kept.settled) this.#entries.delete(older);
		this.#onSettle?.(generation, report);
		return true;
	}

	/** Settles every pending report of a generation before `generation` as `superseded`. */
	supersedeBefore(generation: number): void {
		for (const [older, entry] of this.#entries) {
			if (older < generation && !entry.settled) this.settle(older, { kind: "superseded" });
		}
	}

	/** Settles every pending report as `disposed`. */
	disposeAll(): void {
		for (const [generation, entry] of this.#entries) {
			if (!entry.settled) this.settle(generation, { kind: "disposed" });
		}
	}
}

/** A transition's hold on the conversation its session publishes ({@link SessionCommitPoint.openHold}). */
export interface TransitionHold extends Disposable {
	readonly identity: object;
	/**
	 * `held` from the checkpoint until the transition publishes (`published`) or rolls back (`restored`): while it is
	 * held, readers are given {@link found} and the selection as last published, and no request is built.
	 */
	readonly state: "held" | "published" | "restored";
	/** The conversation readers are given until the transition publishes: found, or rebuilt by a selection since. */
	readonly found: readonly AgentMessage[];
	/** The journal the hold found, as readers are given it while it is held: its leaf and the session's name. */
	readonly foundBinding: { readonly leafId: string | null; readonly sessionName: string | undefined };
	readonly steps: TransitionSteps;
	/**
	 * The parts of a selection committed during the hold, which a transition's adoption yields to (the later choice):
	 * `model` once one named a model, `effort` once one chose an effort.
	 */
	chosenDuringHold(): { readonly model: boolean; readonly effort: boolean };
	/**
	 * The conversation found, built for `route` from the checkpoint's manager state (design section 3, "A hold open"):
	 * a selection committed during the hold prepares for this destination too. Throws when the checkpoint cannot give
	 * it (its journal is not whole and `route` reads before its cut), which answers the selection `failed`.
	 */
	readFound(route: Model): RouteContext;
	/**
	 * Stages the transition's adoption: the agent takes its route, its effort and the context prepared for the
	 * conversation staged; it publishes nothing and notifies nobody until the transition publishes
	 * ({@link publish}). Validated as a commit validates a decided choice: `superseded`, with nothing written, when a
	 * selection committed since the ticket it was prepared at (`basis`), the later choice; `changed`, with nothing
	 * written, when a value the preparation captured moved. Either way the caller prepares again with the parts the
	 * selections committed during the hold left it ({@link chosenDuringHold}).
	 */
	stageAdoption(prepared: PreparedSelection): "staged" | "superseded" | "changed";
	/** Adds to the records the transition owes the journal it moves to, written once it publishes. */
	owe(records: OwedSwitchRecords): void;
	/**
	 * Commit, at the transition's rollback boundary: count the commit, run `install`, publish the session's binding
	 * ({@link HoldSession.published}), then `steps.commit()`, then the owed records as steps after the commit (the
	 * transition's, then each selection committed during the hold in generation order), then the published selection
	 * moves to the one the agent holds; an adoption the hold staged is announced (`model_changed`) only here. `found`
	 * puts the conversation found back in the agent first. `install`, once it committed, may call `writeOwed` to write
	 * the transition's owed records in its own step, before what it writes after them (a reload's kept events, which
	 * go to the same journal); otherwise they are written after the binding. Returns what the session's observers
	 * threw once told: failures after the commit. Only `install` can make it throw.
	 */
	publish(kind: "conversation" | "path" | "found", install?: (writeOwed: () => void) => void): readonly unknown[];
	/**
	 * Roll back, without awaiting: the checkpoint's manager state (unless `manager: false`, for a switch an exclusive
	 * stop refused) and the conversation found as last published; the route and effort a selection committed during
	 * the hold, when one did; the selections committed during the hold keep their records, written to the restored
	 * journal. The adoption and its records are dropped. A rollback of a published conversation counts as a commit.
	 */
	restore(options?: { manager?: boolean }): void;
}

/** The model part of a selection a rollback puts back: the route it served and the model it requested. */
interface KeptModel {
	readonly route: Model | undefined;
	readonly requested: Model | undefined;
	readonly apiChosen: boolean | undefined;
	readonly routePending: boolean;
}

/** The effort part of a selection a rollback puts back: the agent's effort and the session's effort state. */
interface KeptEffort {
	readonly effort: Agent["state"]["thinkingLevel"];
	readonly disableReasoning: boolean;
	readonly effortState: ThinkingSnapshot;
}

/**
 * How many times a route is prepared for one commit before the attempt fails: each `retry` is a value its preparation
 * read that moved before the commit, which an await of the preparation let land.
 */
const MAX_ROUTE_PASSES = 8;

export class SessionCommitPoint {
	readonly #host: CommitPointHost;
	readonly #writers: SelectionWriters;
	readonly #reports: RouteReports;
	readonly #published: PublishedSelectionCell;
	readonly #conversation: ConversationEdits;
	#selectionGeneration = 0;
	#explicitGeneration = 0;
	#conversationGeneration = 0;
	#hold: Hold | undefined;
	#disposed = false;

	constructor(host: CommitPointHost, writers: SelectionWriters) {
		this.#host = host;
		this.#writers = writers;
		this.#reports = new RouteReports((generation, report) => {
			try {
				host.emit({ type: "route_report", generation, report });
			} catch (error) {
				logger.warn("A route report's event failed", { generation, error: String(error) });
			}
		});
		this.#conversation = new ConversationEdits(host.agent, () => {
			this.#conversationGeneration++;
		});
		this.#published = new PublishedSelectionCell(this.#liveSelection());
	}

	get selectionGeneration(): number {
		return this.#selectionGeneration;
	}

	get explicitGeneration(): number {
		return this.#explicitGeneration;
	}

	get conversationGeneration(): number {
		return this.#conversationGeneration;
	}

	/**
	 * The selection the session's readers are given: while a transition holds the conversation (its hold is `held`),
	 * the selection as last published, which only a selection commit moves (design section 3, "A hold open"); else the
	 * selection the session holds now.
	 */
	get published(): PublishedSelection {
		return this.#heldHold() ? this.#published.value : this.#liveSelection();
	}

	/** The transition hold that is open, from its checkpoint until its transition releases it. */
	get hold(): TransitionHold | undefined {
		return this.#hold;
	}

	/**
	 * The open hold while it still holds the conversation found. A selection prepares and commits against it only then:
	 * once its transition published or rolled back, the conversation the session holds is its live one again.
	 */
	#heldHold(): Hold | undefined {
		return this.#hold?.state === "held" ? this.#hold : undefined;
	}

	/** The one path for a conversation edit that keeps the selection (plan section 4). */
	get conversation(): ConversationEdits {
		return this.#conversation;
	}

	/** A decided choice's basis: the current selection generation. */
	ticket(): Ticket {
		return mintTicket(this, this.#selectionGeneration);
	}

	/**
	 * Prepare `intent`, then commit it in one synchronous step (`validate`, `commit.ts`). A `cancel` that answers true
	 * is `cancelled`; a throw in preparation is `failed` with nothing changed (a preset's `settingsFirst` still writes its
	 * roles and default effort: `settings: "written"`). When a value the preparation captured changed meanwhile, or the
	 * route's validity deadline passed, a named choice prepares again. A decided choice (`basis`) prepares again only
	 * when the selection generation it was decided against is still current and only a journal revision or the clock
	 * changed; it answers `superseded` for any other change, the selection generation first (the owner's decision of
	 * 2026-12-28, design section 1 "Commit" step 1). Each pass prepares from scratch, so it re-reads every value it
	 * captures, and each pass after the first has a cause: the change that landed, or the deadline that passed.
	 */
	async select(intent: SelectionIntent): Promise<SelectionOutcome> {
		let cause: PassCause | undefined;
		for (;;) {
			if (this.#disposed) return { kind: "failed", error: new Error("This session's commit point was disposed") };
			if (cause) logger.debug("A selection prepares again", { cause: cause.kind });
			let prepared: PreparedSelection;
			const hold = this.#heldHold();
			try {
				prepared = await prepareSelection(
					{
						host: this.#host,
						selectionGeneration: this.#selectionGeneration,
						explicitGeneration: this.#explicitGeneration,
						conversationGeneration: this.#conversationGeneration,
						hold: hold && { identity: hold.identity, foundRevision: hold.foundRevision },
						effortNow: () => this.#writers.effortState.fields,
						requestedNow: () => this.#writers.requested.model,
					},
					intent,
				);
			} catch (error) {
				if (!intent.settingsFirst) return { kind: "failed", error };
				return this.#writeSettingsFirst(intent, error);
			}
			if (this.#disposed) return { kind: "failed", error: new Error("This session's commit point was disposed") };
			const steps = new TransitionSteps(uncounted);
			const result = commitSelection(this.#commitTarget(), prepared, steps);
			if (result.kind === "changed") {
				cause = result.change;
				continue;
			}
			if (result.kind !== "committed") return result;
			// Step 5: the steps after the commit. Failures are reported beside the committed outcome.
			const { from, to, generation } = result;
			if (from && to && from !== to) steps.run(() => this.#host.closeProviderSessionsForSwitch(from, to));
			steps.run(() => this.#host.derivedView().begin(generation));
			return {
				kind: "committed",
				generation,
				route: result.route,
				...(result.owed ? { owed: result.owed } : {}),
				failuresAfterCommit: steps.failures,
			};
		}
	}

	/**
	 * Prepare a transition's adoption of the model its target names, for {@link TransitionHold.stageAdoption}: the
	 * same preparation as {@link select}'s, for an intent the transition stages instead of committing, since the
	 * transition's own commit publishes it (design section 3, "A hold open"). The session cannot prepare it itself:
	 * the values a preparation reads are this point's. Throws as a preparation does (no credential, metadata or
	 * history unreadable, the resolver refuses), which rolls the transition back.
	 */
	prepareAdoption(intent: SelectionIntent): Promise<PreparedSelection> {
		const hold = this.#heldHold();
		if (!hold) throw new Error("An adoption is prepared while a transition holds the session's conversation");
		return prepareSelection(
			{
				host: this.#host,
				selectionGeneration: this.#selectionGeneration,
				explicitGeneration: this.#explicitGeneration,
				conversationGeneration: this.#conversationGeneration,
				hold: { identity: hold.identity, foundRevision: hold.foundRevision, adoption: true },
				effortNow: () => this.#writers.effortState.fields,
				requestedNow: () => this.#writers.requested.model,
			},
			intent,
		);
	}

	/**
	 * {@link select} for an intent that names no model (an effort, roles or a default effort alone), prepared and
	 * committed in the caller's synchronous step: such a preparation reads nothing it would await. Throws when the
	 * intent names a model.
	 */
	selectNow(intent: SelectionIntent): SelectionOutcome {
		if (intent.model) throw new Error("A selection that names a model is committed through select()");
		const outcome = this.#commitNow(intent, inputs => prepareSelectionNow(inputs, intent));
		// A preparation of no model reads no history.
		return outcome === "needs-read"
			? { kind: "failed", error: new Error("A selection of no model asked for a history read") }
			: outcome;
	}

	/**
	 * {@link select} for the restore of a model this session prepared before (a tagged prewalk's withdrawal puts back
	 * the model it left), its model and its effort committed together in the caller's synchronous step: its metadata
	 * is not read again, so while the session holds its whole history the preparation reads nothing it would await.
	 * `"needs-read"`, with nothing written, when the session does not hold its whole history: the caller restores
	 * through {@link select}, which reads it. A `cancel` is asked in the commit's step, as in {@link select}.
	 */
	restoreNow(intent: SelectionIntent): SelectionOutcome | "needs-read" {
		if (!intent.model) throw new Error("A restore names the model it puts back");
		return this.#commitNow(intent, inputs => prepareRestoreNow(inputs, intent));
	}

	/** Prepares with `prepare` and commits in the caller's synchronous step; nothing awaits between the two. */
	#commitNow(
		intent: SelectionIntent,
		prepare: (inputs: PrepareInputs) => PreparedSelection | "needs-read",
	): SelectionOutcome | "needs-read" {
		let cause: PassCause | undefined;
		for (let pass = 0; ; pass++) {
			if (this.#disposed) return { kind: "failed", error: new Error("This session's commit point was disposed") };
			if (cause) logger.debug("A selection prepares again", { cause: cause.kind });
			const hold = this.#heldHold();
			let prepared: PreparedSelection | "needs-read";
			try {
				prepared = prepare({
					host: this.#host,
					selectionGeneration: this.#selectionGeneration,
					explicitGeneration: this.#explicitGeneration,
					conversationGeneration: this.#conversationGeneration,
					hold: hold && { identity: hold.identity, foundRevision: hold.foundRevision },
					effortNow: () => this.#writers.effortState.fields,
					requestedNow: () => this.#writers.requested.model,
				});
			} catch (error) {
				if (!intent.settingsFirst) return { kind: "failed", error };
				return this.#writeSettingsFirst(intent, error);
			}
			if (prepared === "needs-read") return prepared;
			const steps = new TransitionSteps(uncounted);
			const result = commitSelection(this.#commitTarget(), prepared, steps);
			if (result.kind === "changed") {
				// Nothing awaits between the preparation and its commit: only the clock can move a captured value.
				if (pass >= 2) {
					return { kind: "failed", error: new Error(`A selection kept changing (${result.change.kind})`) };
				}
				cause = result.change;
				continue;
			}
			if (result.kind !== "committed") return result;
			const { from, to, generation } = result;
			if (from && to && from !== to) steps.run(() => this.#host.closeProviderSessionsForSwitch(from, to));
			steps.run(() => this.#host.derivedView().begin(generation));
			return {
				kind: "committed",
				generation,
				route: result.route,
				...(result.owed ? { owed: result.owed } : {}),
				failuresAfterCommit: steps.failures,
			};
		}
	}

	/**
	 * Writes an `auto` effort's per-turn state ({@link EffortResolution}): no selection, so the configured selector and
	 * the selection generation stay. A compare and set: with `generation`, it writes only while that is still the
	 * selection generation, so a resolution decided before a newer selection writes nothing over it (design section 2).
	 * A turn's level writes the effort state, the agent's effort, the record of a changed level, and announces it.
	 * False, with nothing written, when the session is no longer on `auto` or a newer selection committed.
	 */
	resolveEffort(resolution: EffortResolution, options?: { readonly generation?: number }): boolean {
		if (this.#disposed) return false;
		if (options?.generation !== undefined && options.generation !== this.#selectionGeneration) return false;
		const state = this.#writers.effortState;
		switch (resolution.kind) {
			case "keep-base": {
				const pending = state.fields.pendingAutoBaseLevel;
				state.write({ pendingAutoBaseLevel: undefined });
				if (pending === undefined || !state.fields.autoThinking) return false;
				state.write({ autoBaseLevel: pending, autoBaseLevelReleased: false });
				return true;
			}
			case "release-base":
				state.write({ autoBaseLevelReleased: true });
				return true;
			case "classified":
			case "lowered": {
				if (!state.fields.autoThinking) return false;
				const { level } = resolution;
				const changed = state.fields.thinkingLevel !== level;
				state.write({
					thinkingLevel: level,
					autoResolvedLevel: level,
					...(resolution.kind === "classified" ? { pendingAutoBaseLevel: resolution.pendingBase } : {}),
				});
				this.#writers.setRouteEffort(level, false);
				if (changed) this.#writers.records.appendThinkingLevelChange(level, AUTO_THINKING);
				this.#host.emit({
					type: "thinking_level_changed",
					thinkingLevel: level,
					configured: AUTO_THINKING,
					resolved: level,
				});
				return true;
			}
		}
	}

	#writeSettingsFirst(intent: SelectionIntent, error: unknown): SelectionOutcome {
		const settings = this.#host.settings;
		const hold = settings.holdChangeListeners();
		try {
			writeSelectionSettings(settings, this.#writers.settings, {
				roles: intent.roles ?? [],
				...(intent.defaultEffort !== undefined ? { defaultEffort: intent.defaultEffort } : {}),
			});
		} catch (writeError) {
			logger.warn("A preset's settings were not written after its selection failed", {
				error: String(writeError),
			});
			return { kind: "failed", error };
		} finally {
			hold[Symbol.dispose]();
		}
		return { kind: "failed", error, settings: "written" };
	}

	#commitTarget(): CommitTarget {
		return {
			host: this.#host,
			writers: this.#writers,
			reports: this.#reports,
			hold: this.#heldHold(),
			current: prepared => this.#currentDependencies(prepared),
			basisHolds: ticket => ticketMatches(ticket, this, this.#selectionGeneration),
			advance: explicit => {
				if (explicit) this.#explicitGeneration++;
				return ++this.#selectionGeneration;
			},
			contextInstalled: () => {
				this.#conversationGeneration++;
			},
			publish: selection => this.#published.set(selection),
		};
	}

	/**
	 * The values `prepared`'s key holds, read now. The view inputs' revision is the view's own, read live: a surface
	 * prepared before a tool-registry mutation, a settings change or a prompt-input change is prepared again.
	 */
	#currentDependencies(prepared: { readonly dependencies: SelectionDependencies }): SelectionDependencies {
		const host = this.#host;
		const hold = this.#heldHold();
		return captureDependencies({
			selectionGeneration: this.#selectionGeneration,
			explicitGeneration: this.#explicitGeneration,
			conversationGeneration: this.#conversationGeneration,
			holdIdentity: hold?.identity,
			journals: prepared.dependencies.journals.map(({ destination }) => ({
				destination,
				revision: destination === "found" && hold ? hold.foundRevision : host.sessionManager.journalRevision(),
			})),
			registryRevision: host.modelRegistry.routeInputsRevision,
			resolverRevision: host.agent.modelResolverRevision,
			validUntilMs: prepared.dependencies.validUntilMs,
			streaming: host.agent.state.isStreaming,
			pendingModelReturn: host.pendingModelReturn(),
			viewInputsRevision:
				prepared.dependencies.viewInputsRevision === undefined ? undefined : host.viewInputsRevision?.(),
		});
	}

	#liveSelection(): PublishedSelection {
		return {
			requestedModel: this.#writers.requested.model,
			route: this.#host.agent.state.model,
			effort: this.#host.agent.state.thinkingLevel,
			configured: this.#writers.effortState.configured,
			generation: this.#selectionGeneration,
		};
	}

	/**
	 * Hold the conversation this session publishes, for a transition that moves the session to another one: the
	 * checkpoint (`manager`, a switch's captured state, or the manager's state now, and the agent's messages), which
	 * readers keep being given until the transition publishes, with the selection the session holds now as the one
	 * published. The session's own part ({@link CommitPointHost.openHoldSession}) is taken first. Throws when a
	 * transition holds it already.
	 */
	openHold(manager?: SessionManagerStateSnapshot): TransitionHold {
		if (this.#hold) throw new Error("A session transition already holds this session's conversation");
		const host = this.#host;
		const session = host.openHoldSession();
		const checkpoint: Checkpoint = {
			manager: manager ?? host.sessionManager.captureRestorableState(),
			// The live list can grow while a hook runs. Readers and rollback take the same snapshot.
			messages: [...host.agent.state.messages],
			revision: host.sessionManager.journalRevision(),
			selection: {
				route: host.agent.state.model,
				effort: host.agent.state.thinkingLevel,
				disableReasoning: host.agent.state.disableReasoning === true,
				requested: this.#writers.requested.model,
				apiChosen: this.#writers.requested.apiChosen,
				routePending: this.#writers.requested.routePending,
				effortState: this.#writers.effortState.snapshot(),
			},
		};
		this.#published.set(this.#liveSelection());
		// The hold reaches this point only through these, and only while it is the open one.
		const access: HoldAccess = {
			host,
			writers: this.#writers,
			session,
			holds: () => this.#hold === hold,
			release: () => {
				if (this.#hold === hold) this.#hold = undefined;
			},
			published: () => this.#published.value,
			publishLive: () => this.#published.set(this.#liveSelection()),
			validate: prepared =>
				validate(prepared, this.#currentDependencies(prepared), ticket =>
					ticketMatches(ticket, this, this.#selectionGeneration),
				),
			advance: () => ++this.#selectionGeneration,
			contextInstalled: () => {
				this.#conversationGeneration++;
			},
		};
		const hold = new Hold(access, checkpoint);
		this.#hold = hold;
		return hold;
	}

	/** The route report of selection `generation` ({@link RouteReports}). */
	routeReport(generation: number): Promise<RouteReport> {
		if (generation < this.#selectionGeneration && this.#reports.settled(generation) === undefined) {
			return Promise.resolve({ kind: "superseded" });
		}
		return this.#reports.report(generation);
	}

	/**
	 * The hook a session registers with `agent.setSessionRouteHook` (design section 3b): each run's route is prepared
	 * ({@link prepareRoute}: the router's choice, the candidate's context and request surface, their fit) and committed
	 * here ({@link commitRoute}), through the same commit point as every selection. `route` is the session's own part
	 * of that path. A commit that keeps answering `retry` (what the route was prepared from keeps moving) fails the
	 * run after {@link MAX_ROUTE_PASSES} preparations, its report `failed`.
	 */
	sessionRouteHook(route: RouteHost): AgentSessionRouteHook {
		let passes = 0;
		return {
			prepare: request => {
				if (this.#disposed) throw new Error("This session's commit point was disposed");
				return prepareRoute(this.#routeInputs(route, "run"), request);
			},
			commit: prepared => {
				const token = prepared.token as PreparedRoute;
				const answer = commitRoute(this.#commitTarget(), token, route);
				if (!("kind" in answer) || answer.kind !== "retry") {
					passes = 0;
					return answer;
				}
				if (++passes < MAX_ROUTE_PASSES) return answer;
				passes = 0;
				const error = new Error("What the run's route was prepared from kept changing before its commit");
				this.#reports.settle(token.generation, { kind: "failed", cause: error });
				throw error;
			},
		};
	}

	/**
	 * The idle preflight between runs (design section 1, "Outcome"): the route the next run will most likely take for
	 * the requested model, prepared ({@link prepareServedRoute}: no router wait, no fit) and committed as a run's route
	 * is ({@link commitRoute}), so its install settles the selection's route report. Undefined, with nothing written,
	 * while a run is in flight, a model-return handoff waits for the run that returns, or the session requests no
	 * model. Otherwise whether the route changed. A preparation that throws settles the report `failed` with the cause
	 * and throws on, as a run's does.
	 */
	async serveRequested(route: RouteHost): Promise<{ readonly changed: boolean } | undefined> {
		for (let pass = 0; pass < MAX_ROUTE_PASSES; pass++) {
			if (this.#disposed) return undefined;
			const generation = this.#selectionGeneration;
			let prepared: PreparedRoute | undefined;
			try {
				prepared = await prepareServedRoute(this.#routeInputs(route, "idle"));
			} catch (error) {
				// As a run's preparation that throws: the selection's report settles `failed` with the cause.
				this.#reports.settle(generation, { kind: "failed", cause: error });
				throw error;
			}
			if (!prepared || this.#disposed) return undefined;
			const answer = commitRoute(this.#commitTarget(), prepared, route);
			if ("kind" in answer && answer.kind === "retry") continue;
			return { changed: "kind" in answer && answer.kind === "installed" };
		}
		throw new Error("What the requested model's route was prepared from kept changing before its commit");
	}

	#routeInputs(route: RouteHost, source: "run" | "idle"): RoutePrepareInputs {
		return {
			host: this.#host,
			route,
			source,
			basis: () => ({
				selectionGeneration: this.#selectionGeneration,
				explicitGeneration: this.#explicitGeneration,
				conversationGeneration: this.#conversationGeneration,
				holdIdentity: this.#heldHold()?.identity,
			}),
			report: (generation, report) => {
				this.#reports.settle(generation, report);
			},
		};
	}

	/**
	 * The named holders of the prewalk hand-off clear besides a commit (`/new`, the start of a new auto task): they end
	 * an explicit choice's ownership with no selection, so the explicit generation moves.
	 */
	endHandoffOwnership(cause: "new-session" | "auto-task"): void {
		this.#explicitGeneration++;
		logger.debug("Prewalk hand-off ownership ended", { cause });
	}

	/** Settles every pending route report `disposed`; a selection after this fails. */
	dispose(): void {
		this.#disposed = true;
		this.#reports.disposeAll();
	}
}

/** The selection a hold found: what its rollback puts back where no selection committed during the hold chose. */
interface FoundSelection extends KeptModel, KeptEffort {}

/** The checkpoint a hold took: what its rollback puts back. */
interface Checkpoint {
	readonly manager: SessionManagerStateSnapshot;
	readonly messages: readonly AgentMessage[];
	readonly revision: JournalRevision;
	readonly selection: FoundSelection;
}

class Hold implements TransitionHold, HeldForCommit {
	readonly identity: object = {};
	/**
	 * The transition's steps after its commit. Its commit counts nothing itself: the hold counts where the
	 * conversation moves ({@link publish}, the rollback of a published one in {@link restore}).
	 */
	readonly steps = new TransitionSteps(uncounted);
	readonly #access: HoldAccess;
	readonly #checkpoint: Checkpoint;
	#found: readonly AgentMessage[];
	/** The model part of the last selection committed during the hold that named a model; a rollback keeps it. */
	#keptModel: KeptModel | undefined;
	/** The effort of the last selection committed during the hold that chose one; a rollback keeps it. */
	#keptEffort: KeptEffort | undefined;
	/** The transition staged its adoption: the publish announces the route it installed. */
	#staged = false;
	#state: "held" | "published" | "restored" = "held";
	#owedSwitch: OwedSwitchRecords = {};
	readonly #owedSelections: { readonly generation: number; readonly records: SelectionRecordDraft }[] = [];

	constructor(access: HoldAccess, checkpoint: Checkpoint) {
		this.#access = access;
		this.#checkpoint = checkpoint;
		this.#found = checkpoint.messages;
	}

	get state(): "held" | "published" | "restored" {
		return this.#state;
	}

	get found(): readonly AgentMessage[] {
		return this.#found;
	}

	get foundBinding(): { readonly leafId: string | null; readonly sessionName: string | undefined } {
		const { leafId, sessionName } = this.#checkpoint.manager;
		return { leafId, sessionName };
	}

	/** The found conversation's journal revision: the checkpoint's, which nothing moves. */
	get foundRevision(): JournalRevision {
		return this.#checkpoint.revision;
	}

	/** The point's access while this hold is the open one; undefined after it was released. */
	#open(): HoldAccess | undefined {
		return this.#access.holds() ? this.#access : undefined;
	}

	#held(): HoldAccess {
		const access = this.#open();
		if (!access) throw new Error("This session transition no longer holds the conversation");
		return access;
	}

	readFound(route: Model): RouteContext {
		const { host } = this.#held();
		return readSnapshotRouteContext(this.#checkpoint.manager, route, this.#checkpoint.revision, data =>
			host.sessionManager.resolveFrameData(data),
		);
	}

	published(): PublishedSelection {
		return this.#held().published();
	}

	chosenDuringHold(): { readonly model: boolean; readonly effort: boolean } {
		return { model: this.#keptModel !== undefined, effort: this.#keptEffort !== undefined };
	}

	replaceFound(messages: readonly AgentMessage[]): void {
		this.#found = messages;
	}

	oweSelection(generation: number, records: SelectionRecordDraft): void {
		this.#owedSelections.push({ generation, records });
	}

	keepRoute(route: Model | undefined, kept: { readonly model: boolean; readonly effort: boolean }): void {
		const { host, writers } = this.#held();
		if (kept.model) {
			this.#keptModel = {
				route,
				requested: writers.requested.model,
				apiChosen: writers.requested.apiChosen,
				routePending: writers.requested.routePending,
			};
		}
		if (kept.effort) {
			this.#keptEffort = {
				effort: host.agent.state.thinkingLevel,
				disableReasoning: host.agent.state.disableReasoning === true,
				effortState: writers.effortState.snapshot(),
			};
		}
	}

	stageAdoption(prepared: PreparedSelection): "staged" | "superseded" | "changed" {
		if (this.#state !== "held") throw new Error("A session transition staged an adoption it no longer holds");
		const access = this.#held();
		const verdict = access.validate(prepared);
		if (verdict.kind === "superseded" || verdict.kind === "cancelled") return "superseded";
		if (verdict.kind === "changed") return "changed";
		const { host, writers } = access;
		this.#staged = true;
		const { requested, route, deferred } = prepared;
		const installs = route !== undefined && deferred === undefined;
		if (requested) {
			writers.requested.set(requested.model, requested.apiChosen);
			writers.requested.setRoutePending(deferred !== undefined);
			host.requestedModelChanged?.(host.agent.state.isStreaming);
		}
		if (installs) writers.installPrepared(route);
		const effort = prepared.effort;
		if (effort !== "keep") {
			const choice = prepared.intent.effort;
			if (choice?.kind === "snapshot") writers.effortState.restore(choice.snapshot);
			else writers.effortState.choose(effort.configured, effort.disableReasoning ? "off" : effort.level);
			// The route installed runs at its chain entry's own level when it names one (a fallback's `:high`).
			const routeEffort = (installs && prepared.routeEffort) || effort;
			writers.setRouteEffort(routeEffort.level, routeEffort.disableReasoning);
		}
		const context = prepared.contexts.staged;
		if (installs && context) {
			writers.installContext(context);
			host.sessionManager.adoptColdCutModel(context.route);
			access.contextInstalled();
		}
		// A decided choice prepared before the adoption is older than it: it answers `superseded`.
		access.advance();
		return "staged";
	}

	owe(records: OwedSwitchRecords): void {
		this.#owedSwitch = { ...this.#owedSwitch, ...records };
	}

	publish(kind: "conversation" | "path" | "found", install?: (writeOwed: () => void) => void): readonly unknown[] {
		const access = this.#open();
		if (!access || this.#state !== "held") {
			throw new Error("A session transition published a conversation it no longer holds");
		}
		const { host, writers, session } = access;
		if (kind === "found") host.agent.replaceMessages([...this.#found]);
		// The conversation the transition staged is the session's from here: a request built before it is refused.
		host.countTransitionCommit();
		install?.(() => this.#writeOwedSwitch(access));
		this.#state = "published";
		const observerFailures = [...session.published(kind)];
		this.#writeOwedSwitch(access);
		this.#writeOwedSelections(writers);
		const before = access.published().route;
		access.publishLive();
		// Only an adoption staged here is announced here: a transition that installed its route itself announced it.
		if (this.#staged && before !== host.agent.state.model) {
			try {
				host.emit({ type: "model_changed" });
			} catch (error) {
				observerFailures.push(error);
			}
		}
		return observerFailures;
	}

	/**
	 * The transition's owed records, once, as steps after the commit ({@link steps}), in the order the agent holds
	 * them: the model change, the interrupted turn's abort, then the rebuilt eval state after them. A selection
	 * committed during the hold after the adoption writes its own records after these ({@link #writeOwedSelections}),
	 * so the journal names the newer choice last; one recorded under another role leaves the model change the
	 * session's choice for its own role.
	 */
	#writeOwedSwitch(access: HoldAccess): void {
		const { host, writers } = access;
		this.steps.commit();
		const { modelChange, interruptedTurnAbort, evalStateTail } = this.#owedSwitch;
		this.#owedSwitch = {};
		if (modelChange !== undefined) this.steps.run(() => writers.records.appendModelChange(modelChange));
		if (interruptedTurnAbort) this.steps.run(() => host.sessionManager.appendMessage(interruptedTurnAbort));
		if (evalStateTail) this.steps.run(() => host.persistEvalStateTail(evalStateTail));
	}

	#writeOwedSelections(writers: SelectionWriters): void {
		const owed = [...this.#owedSelections].sort((a, b) => a.generation - b.generation);
		this.#owedSelections.length = 0;
		for (const { records } of owed) this.steps.run(() => appendSelectionRecords(writers.records, records));
	}

	restore(options?: { manager?: boolean }): void {
		const access = this.#open();
		if (!access || this.#state === "restored") return;
		const republish = this.#state === "published";
		// Readers were given the published selection while the hold was held, which the rollback puts back as it is;
		// once the transition published, they were given its route, which the rollback takes back from them.
		const announced = republish ? access.host.agent.state.model : undefined;
		this.#putBack(access, options?.manager !== false);
		// The rollback of a published conversation moves it again: a request built on it is refused.
		if (republish) access.host.countTransitionCommit();
		access.session.restored(republish);
		if (republish && announced !== access.host.agent.state.model) {
			try {
				access.host.emit({ type: "model_changed" });
			} catch (error) {
				logger.warn("A model_changed observer failed after a session transition rolled back", {
					error: String(error),
				});
			}
		}
	}

	/**
	 * One synchronous step: the checkpoint's manager state (with `restoreManager`), the selection the hold found or
	 * the one a selection committed during the hold kept (its model part and its effort each), and the conversation
	 * found as last published, already built for the kept route. The adoption is dropped with what it wrote. Then the
	 * kept selections' records are written to the restored journal.
	 */
	#putBack(access: HoldAccess, restoreManager: boolean): void {
		const { host, writers, session } = access;
		// Also for a session disposed meanwhile: its closed manager then names the journal the session ended on.
		if (restoreManager) host.sessionManager.restoreState(this.#checkpoint.manager);
		// The agent of a disposed session takes nothing back.
		if (session.putBack(restoreManager)) {
			const model = this.#keptModel ?? this.#checkpoint.selection;
			const effort = this.#keptEffort ?? this.#checkpoint.selection;
			if (writers.requested.model !== model.requested || writers.requested.apiChosen !== model.apiChosen) {
				writers.requested.set(model.requested, model.apiChosen);
			}
			writers.requested.setRoutePending(model.routePending);
			if (model.route && host.agent.state.model !== model.route) {
				writers.installPrepared(host.agent.prepareModel(model.route, { resolved: true }));
			}
			const now = writers.effortState.snapshot();
			const kept = effort.effortState;
			// Written only when it moved: a restore drops the turn's pending classification.
			if (
				now.level !== kept.level ||
				now.auto !== kept.auto ||
				now.resolved !== kept.resolved ||
				now.baseLevel !== kept.baseLevel ||
				now.baseLevelReleased !== kept.baseLevelReleased
			) {
				writers.effortState.restore(kept);
			}
			if (
				host.agent.state.thinkingLevel !== effort.effort ||
				(host.agent.state.disableReasoning === true) !== effort.disableReasoning
			) {
				writers.setRouteEffort(effort.effort, effort.disableReasoning);
			}
			if (host.agent.state.messages !== this.#found) host.agent.replaceMessages([...this.#found]);
		}
		this.#state = "restored";
		this.steps.commit();
		this.#writeOwedSelections(writers);
	}

	[Symbol.dispose](): void {
		const access = this.#open();
		if (!access) return;
		if (this.#state === "held") {
			const moved = access.host.sessionManager.getSessionFile() !== this.#checkpoint.manager.sessionFile;
			this.#putBack(access, moved);
		}
		access.release();
		access.session.ended();
	}
}

/** What an open hold reaches of its commit point, given to it by {@link SessionCommitPoint.openHold}. */
interface HoldAccess {
	readonly host: CommitPointHost;
	readonly writers: SelectionWriters;
	/** The session's own part of the hold ({@link CommitPointHost.openHoldSession}). */
	readonly session: HoldSession;
	/** Whether the hold is still the point's open one. */
	holds(): boolean;
	/** Ends the hold: the point holds no conversation from here on. */
	release(): void;
	/** The selection as last published. */
	published(): PublishedSelection;
	/** Publishes the selection the agent holds now. */
	publishLive(): void;
	/** Validates a prepared adoption as a commit validates a selection (`validate`, `commit.ts`). */
	validate(prepared: PreparedSelection): Validation;
	/** Moves the selection generation for a staged adoption; returns the new one. */
	advance(): number;
	/** Moves the conversation generation: the adoption installed a context. */
	contextInstalled(): void;
}

/**
 * The `onCommit` of a selection's steps and of a hold's own steps: neither counts a transition commit
 * ({@link CommitPointHost.countTransitionCommit}).
 */
function uncounted(): void {}
