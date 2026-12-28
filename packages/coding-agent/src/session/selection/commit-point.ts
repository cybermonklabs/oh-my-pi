/**
 * A session's one commit point for model selections and session transitions (INFRA-3570 design sections 1-3). Every
 * selection is an intent ({@link SessionCommitPoint.select}): prepared (async, no visible writes), then committed in
 * one synchronous step (`commit.ts`). A transition holds the session's conversation through it
 * ({@link SessionCommitPoint.openHold}), and its post-commit steps run in {@link TransitionSteps}.
 */
import type { Agent, AgentMessage, AgentSessionRouteHook } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import type { AgentSessionEvent } from "../agent-session-events";
import type { RouteCandidate } from "../model-router";
import type { SessionManager, SessionManagerStateSnapshot } from "../session-manager";
import { type CommitTarget, commitSelection, type HeldForCommit, type PassCause } from "./commit";
import { ConversationEdits } from "./conversation";
import { captureDependencies } from "./dependencies";
import { prepareSelection } from "./prepare";
import { PublishedSelectionCell } from "./snapshot";
import { mintTicket, ticketMatches } from "./ticket";
import type {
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
	 * is refused at its send. Every {@link TransitionSteps} the commit point builds calls it once, at its commit.
	 */
	countTransitionCommit(): void;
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
	readonly #entries = new Map<
		number,
		{
			readonly promise: Promise<RouteReport>;
			readonly resolve: (report: RouteReport) => void;
			settled?: RouteReport;
		}
	>();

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
	/** The conversation readers are given until the transition publishes: found, or rebuilt by a selection since. */
	readonly found: readonly AgentMessage[];
	readonly steps: TransitionSteps;
	/** Stages the transition's adoption: the agent takes its route and context; it publishes nothing, notifies nobody. */
	stageAdoption(prepared: PreparedSelection): void;
	/** Adds to the records the transition owes the journal it moves to, written once it publishes. */
	owe(records: OwedSwitchRecords): void;
	/**
	 * Commit, at the transition's rollback boundary: run `install`, then `steps.commit()`, then the owed records as
	 * steps after the commit (the transition's, then each selection committed during the hold in generation order),
	 * then the published selection moves to the one the agent holds. `found` puts the conversation found back in the
	 * agent first. Returns what the session's observers threw once told: failures after the commit. Only `install`
	 * can make it throw.
	 */
	publish(kind: "conversation" | "path" | "found", install?: () => void): readonly unknown[];
	/**
	 * Roll back, without awaiting: the checkpoint's manager state (unless `manager: false`, for a switch an exclusive
	 * stop refused) and the conversation found as last published, on the route the last selection committed; the
	 * selections committed during the hold keep their records, written to the restored journal. The adoption and its
	 * records are dropped.
	 */
	restore(options?: { manager?: boolean }): void;
}

/** The route state a rollback puts back: the last selection's route and effort. */
interface KeptRoute {
	readonly model: Model | undefined;
	readonly effort: Agent["state"]["thinkingLevel"];
	readonly disableReasoning: boolean;
}

export class SessionCommitPoint {
	readonly #host: CommitPointHost;
	readonly #writers: SelectionWriters;
	readonly #reports = new RouteReports();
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

	/** The selection as last committed: what the session's model and effort getters read while a hold is open. */
	get published(): PublishedSelection {
		return this.#published.value;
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
			try {
				prepared = await prepareSelection(
					{
						host: this.#host,
						selectionGeneration: this.#selectionGeneration,
						explicitGeneration: this.#explicitGeneration,
						conversationGeneration: this.#conversationGeneration,
						hold: this.#hold && { identity: this.#hold.identity, foundRevision: this.#hold.foundRevision },
					},
					intent,
				);
			} catch (error) {
				if (!intent.settingsFirst) return { kind: "failed", error };
				return this.#writeSettingsFirst(intent, error);
			}
			if (this.#disposed) return { kind: "failed", error: new Error("This session's commit point was disposed") };
			const steps = new TransitionSteps(() => this.#host.countTransitionCommit());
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
			hold: this.#hold,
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

	/** The values `prepared`'s key holds, read now. */
	#currentDependencies(prepared: PreparedSelection): SelectionDependencies {
		const host = this.#host;
		const hold = this.#hold;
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
			viewInputsRevision: prepared.dependencies.viewInputsRevision,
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
	 * readers keep being given until the transition publishes. Throws when a transition holds it already.
	 */
	openHold(manager?: SessionManagerStateSnapshot): TransitionHold {
		if (this.#hold) throw new Error("A session transition already holds this session's conversation");
		const host = this.#host;
		const checkpoint: Checkpoint = {
			manager: manager ?? host.sessionManager.captureRestorableState(),
			// The live list can grow while a hook runs. Readers and rollback take the same snapshot.
			messages: [...host.agent.state.messages],
			revision: host.sessionManager.journalRevision(),
			route: {
				model: host.agent.state.model,
				effort: host.agent.state.thinkingLevel,
				disableReasoning: host.agent.state.disableReasoning === true,
			},
		};
		// The hold reaches this point only through these, and only while it is the open one.
		const access: HoldAccess = {
			host,
			writers: this.#writers,
			holds: () => this.#hold === hold,
			release: () => {
				if (this.#hold === hold) this.#hold = undefined;
			},
			published: () => this.#published.value,
			publishLive: () => this.#published.set(this.#liveSelection()),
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

	/** The hook a session registers with `agent.setSessionRouteHook`; its route path is wired in phase P6c. */
	sessionRouteHook(): AgentSessionRouteHook {
		return {
			prepare: async () => {
				throw new Error("The session route hook is not wired yet (INFRA-3570 phase P6c)");
			},
			commit: () => {
				throw new Error("The session route hook is not wired yet (INFRA-3570 phase P6c)");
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

/** The checkpoint a hold took: what its rollback puts back. */
interface Checkpoint {
	readonly manager: SessionManagerStateSnapshot;
	readonly messages: readonly AgentMessage[];
	readonly revision: JournalRevision;
	readonly route: KeptRoute;
}

class Hold implements TransitionHold, HeldForCommit {
	readonly identity: object = {};
	readonly steps: TransitionSteps;
	readonly #access: HoldAccess;
	readonly #checkpoint: Checkpoint;
	#found: readonly AgentMessage[];
	#kept: KeptRoute;
	#state: "held" | "published" | "restored" = "held";
	#owedSwitch: OwedSwitchRecords = {};
	readonly #owedSelections: { readonly generation: number; readonly records: SelectionRecordDraft }[] = [];

	constructor(access: HoldAccess, checkpoint: Checkpoint) {
		this.#access = access;
		this.#checkpoint = checkpoint;
		this.#found = checkpoint.messages;
		this.#kept = checkpoint.route;
		this.steps = new TransitionSteps(() => access.host.countTransitionCommit());
	}

	get found(): readonly AgentMessage[] {
		return this.#found;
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

	replaceFound(messages: readonly AgentMessage[]): void {
		this.#found = messages;
	}

	oweSelection(generation: number, records: SelectionRecordDraft): void {
		this.#owedSelections.push({ generation, records });
	}

	keepRoute(model: Model | undefined): void {
		const { host } = this.#held();
		this.#kept = {
			model,
			effort: host.agent.state.thinkingLevel,
			disableReasoning: host.agent.state.disableReasoning === true,
		};
	}

	stageAdoption(prepared: PreparedSelection): void {
		if (this.#state !== "held") throw new Error("A session transition staged an adoption it no longer holds");
		const { writers } = this.#held();
		if (prepared.route) writers.installPrepared(prepared.route);
		if (prepared.contexts.staged) writers.installContext(prepared.contexts.staged);
		if (prepared.requested) writers.requested.set(prepared.requested.model, prepared.requested.apiChosen);
		if (prepared.effort !== "keep") writers.setRouteEffort(prepared.effort.level, prepared.effort.disableReasoning);
	}

	owe(records: OwedSwitchRecords): void {
		this.#owedSwitch = { ...this.#owedSwitch, ...records };
	}

	publish(kind: "conversation" | "path" | "found", install?: () => void): readonly unknown[] {
		const access = this.#open();
		if (!access || this.#state !== "held") {
			throw new Error("A session transition published a conversation it no longer holds");
		}
		const { host, writers } = access;
		if (kind === "found") host.agent.replaceMessages([...this.#found]);
		// The conversation the transition staged is the session's from here: a request built before it is refused.
		host.countTransitionCommit();
		install?.();
		this.#state = "published";
		this.steps.commit();
		const { modelChange, interruptedTurnAbort, evalStateTail } = this.#owedSwitch;
		if (modelChange !== undefined) {
			this.steps.run(() => {
				// The requested model, not the route serving it: a fallback that serves the switch's model keeps it the
				// session's selection. A selection made since recorded its own change, and is the newer one.
				const requested = writers.requested.model ?? host.agent.state.model;
				if (requested && `${requested.provider}/${requested.id}` === modelChange) {
					writers.records.appendModelChange(modelChange);
				}
			});
		}
		if (interruptedTurnAbort) this.steps.run(() => host.sessionManager.appendMessage(interruptedTurnAbort));
		if (evalStateTail) this.steps.run(() => host.persistEvalStateTail(evalStateTail));
		this.#writeOwedSelections(writers);
		const before = access.published().route;
		access.publishLive();
		const observerFailures: unknown[] = [];
		if (before !== host.agent.state.model) {
			try {
				host.emit({ type: "model_changed" });
			} catch (error) {
				observerFailures.push(error);
			}
		}
		return observerFailures;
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
		this.#putBack(access, options?.manager !== false);
		// The rollback of a published conversation moves it again: a request built on it is refused.
		if (republish) access.host.countTransitionCommit();
	}

	#putBack(access: HoldAccess, restoreManager: boolean): void {
		const { host, writers } = access;
		if (restoreManager) host.sessionManager.restoreState(this.#checkpoint.manager);
		const kept = this.#kept;
		if (kept.model && host.agent.state.model !== kept.model) {
			writers.installPrepared(host.agent.prepareModel(kept.model, { resolved: true }));
		}
		writers.setRouteEffort(kept.effort, kept.disableReasoning);
		if (host.agent.state.messages !== this.#found) host.agent.replaceMessages([...this.#found]);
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
	}
}

/** What an open hold reaches of its commit point, given to it by {@link SessionCommitPoint.openHold}. */
interface HoldAccess {
	readonly host: CommitPointHost;
	readonly writers: SelectionWriters;
	/** Whether the hold is still the point's open one. */
	holds(): boolean;
	/** Ends the hold: the point holds no conversation from here on. */
	release(): void;
	/** The selection as last published. */
	published(): PublishedSelection;
	/** Publishes the selection the agent holds now. */
	publishLive(): void;
}
