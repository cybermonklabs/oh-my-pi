/**
 * Goal mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`).
 *
 * The durable lifecycle (create/resume/pause/drop, accounting, persistence) is
 * `GoalRuntime`, shared with the TUI and the `goal` tool. This controller adds
 * what `InteractiveMode` otherwise owns: the goal tool's place in the active
 * tool set, completion/drop exit, reattach after a session change, and an
 * opt-in continuation driver keyed to agent lifecycle events instead of an
 * editor idle window.
 */
import type { Goal } from "../../tools/details/goal";
import { logger } from "@oh-my-pi/pi-utils";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../../goals/settings";
import { type GoalModeState, goalContinuationActivity, goalFromModeData } from "../../goals/state";
import {
	formatGoalDetails,
	GOAL_ALREADY_ACTIVE,
	GOAL_RESUME_FIRST,
	parseGoalBudget,
	parseGoalSubcommand,
} from "../../goals/subcommand";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import { GOAL_COMPLETED_CUSTOM_TYPE } from "../../session/session-entries";
import type { GoalCommandOptions, GoalCommandResult } from "../../slash-commands/types";

/** `goal.continuationModes` value that enables automatic continuation for RPC hosts. */
export const RPC_GOAL_CONTINUATION_MODE = "rpc";

export type RpcGoalOp = "get" | "create" | "resume" | "pause" | "drop";

export interface RpcGoalCommand {
	op: RpcGoalOp;
	objective?: string;
	token_budget?: number;
}

export interface RpcGoalResult {
	goal: Goal | null;
	state: GoalModeState | null;
}

interface GoalCommandScope {
	transcript: string;
	sessionGeneration: number;
	abortGeneration: number;
	command?: GoalCommandOptions;
}

const SESSION_CHANGED = "The session changed while the goal was being updated.";

export type RpcGoalSession = Pick<
	AgentSession,
	| "settings"
	| "sessionManager"
	| "sessionGeneration"
	| "goalRuntime"
	| "getGoalModeState"
	| "setGoalModeState"
	| "getPlanModeState"
	| "restrictToolNames"
	| "getEnabledToolNames"
	| "setActiveToolsByName"
	| "sendGoalModeContext"
	| "getTodoPhases"
	| "promptCustomMessage"
	| "waitForIdle"
	| "waitForAdmittedSubmissions"
	| "isStreaming"
	| "isRunActive"
	| "isDisposed"
	| "isSessionTransitioning"
	| "hasAdmittedSubmission"
	| "isExtensionCommandRunning"
	| "queuedMessageCount"
>;

export class RpcGoalController {
	readonly #session: RpcGoalSession;
	/** Whether goal mode added `goal` to the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	/** Continuation turns submitted whose run has not reached its `agent_end`. */
	#pendingContinuationTurns = 0;
	#previousContinuationActivity: string | undefined;
	/** A continuation turn made no new progress; wait for the host before continuing. */
	#suppressContinuation = false;
	/**
	 * Set by a host abort; only host action (a prompt, or `goal create`/`resume`) clears it.
	 * Unlike {@link #suppressContinuation}, no turn's `agent_end` can re-arm it, so the
	 * aborted turn's own end cannot schedule another goal turn whatever its activity.
	 */
	#hostStopped = false;
	#hostAbortGeneration = 0;
	/** Continuation waits while a host prepares the first prompt for this transcript. */
	#firstTurnReservations: GoalCommandScope[] = [];
	/** A continuation has been decided and is waiting for the session to go idle. */
	#continuationScheduled = false;
	/** Bumped by a host abort or session change; a waiting continuation from before is void. */
	#continuationGeneration = 0;
	/** Tool-set restoration triggered by session events; commands and reads wait for it. */
	#exitTask: Promise<void> = Promise.resolve();
	/** Session changes in progress; goal turns are held until they end. */
	#sessionChanges = 0;
	/** Transcript (session manager) id when the outermost in-progress change began. */
	#sessionBeforeChange: string | undefined;
	/** A goal turn was waiting or became due during the change; report busy until it ends. */
	#heldDuringChange = false;
	/** Reconciles run one at a time, each against the transcript current when it starts. */
	#reconcileTask: Promise<void> = Promise.resolve();
	/** Reconciles queued or running. */
	#reconcilesPending = 0;
	/**
	 * The in-progress change began while a reconcile was queued or running, so that
	 * reconcile may have read a transcript this change later replaced or rolled back:
	 * reconcile again (after it) when the change ends, whatever the ids say.
	 */
	#changeOverlappedReconcile = false;
	readonly #onContinuationDropped: (() => void) | undefined;

	/**
	 * @param onContinuationDropped called when a pending continuation is abandoned
	 *   (a gate closed while it waited), so settle reporting can re-check.
	 */
	constructor(session: RpcGoalSession, onContinuationDropped?: () => void) {
		this.#session = session;
		this.#onContinuationDropped = onContinuationDropped;
	}

	/**
	 * True while a goal continuation has been decided but not yet admitted. Hosts and
	 * quiescence checks must treat the session as busy during this window.
	 */
	get continuationPending(): boolean {
		// A change that is holding a goal turn may resume it when cancelled: not settled meanwhile.
		return this.#continuationScheduled || (this.#sessionChanges > 0 && this.#heldDuringChange);
	}

	/**
	 * The host interrupted the session (`abort`). Stop automatic continuation until
	 * the host acts again. Called before the abort starts, so the aborted run's own
	 * `agent_end` cannot schedule another goal turn. The runtime separately pauses the
	 * interrupted goal, so in practice only `goal resume`/`create` restarts it.
	 */
	stopForHostAbort(): void {
		this.#hostAbortGeneration++;
		this.#hostStopped = true;
		this.#suppressContinuation = true;
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
	}

	get hostAbortGeneration(): number {
		return this.#hostAbortGeneration;
	}

	get #state(): RpcGoalResult {
		const state = this.#session.getGoalModeState();
		return { goal: state?.goal ?? null, state: state ?? null };
	}

	/**
	 * Resolves once queued goal exits and reconciles (including ones queued while
	 * waiting) have run. Host commands and reads wait for it so they never act on
	 * the previous transcript's goal. Not for use inside extension notifications.
	 */
	async settled(): Promise<void> {
		for (let tail = this.#reconcileTask; ; tail = this.#reconcileTask) {
			await this.#exitTask;
			await tail;
			if (tail === this.#reconcileTask) return;
		}
	}

	/**
	 * Call before any session change or tree navigation (RPC command or extension
	 * action). Waits for a pending goal exit so it cannot land in the next session,
	 * voids a waiting continuation, and holds new goal turns until
	 * {@link endSessionChange}.
	 */
	async beginSessionChange(): Promise<void> {
		if (this.#sessionChanges++ === 0) {
			// The transcript id, not `session.sessionId`: a host-pinned provider session id
			// (`--provider-session-id`) does not change when the transcript does.
			this.#sessionBeforeChange = this.#session.sessionManager.getSessionId();
			this.#heldDuringChange = this.#continuationScheduled || this.#continuationWanted();
		}
		if (this.#reconcilesPending > 0) this.#changeOverlappedReconcile = true;
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		await this.#exitTask;
	}

	/**
	 * Call after the change resolves, is cancelled, or throws. Only a change that
	 * actually switched the transcript adopts the target session's goal; an active
	 * goal stays active across it, as in the TUI. A cancelled or no-op change (same
	 * session, for example tree navigation or reopening the open session) leaves the
	 * running goal untouched and resumes continuation.
	 *
	 * `detachedRun`: the change stopped the running agent (new, switch, reload). A
	 * detached continuation turn never reaches its `agent_end`, so it no
	 * longer counts as pending. Never throws; settlement is re-checked afterwards.
	 */
	async endSessionChange(options?: { detachedRun?: boolean }): Promise<void> {
		if (options?.detachedRun) {
			this.#pendingContinuationTurns = 0;
			this.#previousContinuationActivity = undefined;
		}
		if (--this.#sessionChanges > 0) return;
		const switched =
			this.#changeOverlappedReconcile || this.#session.sessionManager.getSessionId() !== this.#sessionBeforeChange;
		this.#changeOverlappedReconcile = false;
		this.#sessionBeforeChange = undefined;
		this.#heldDuringChange = false;
		try {
			if (switched && this.#reconcilesPending > 0) {
				// A reconcile is running, possibly the one whose extension notification
				// started this change: queue behind it without waiting, or the two would
				// wait on each other. Settlement is re-checked once it has run.
				void this.reconcile({ preserveActiveGoal: true })
					.then(() => this.#scheduleContinuation())
					.catch(reportControllerError)
					.finally(() => this.#onContinuationDropped?.());
				return;
			}
			if (switched) await this.reconcile({ preserveActiveGoal: true });
			this.#scheduleContinuation();
		} catch (error) {
			reportControllerError(error);
		}
		this.#onContinuationDropped?.();
	}

	#queueExit(exit: () => Promise<void>): void {
		this.#exitTask = this.#exitTask.then(exit).catch(reportControllerError);
	}

	async handle(command: RpcGoalCommand): Promise<RpcGoalResult> {
		const scope = this.#openScope();
		await this.settled();
		this.#assertSameTranscript(scope);
		switch (command.op) {
			case "get":
				return this.#state;
			case "create":
				await this.#create(command, scope);
				break;
			case "resume":
				await this.#resume(scope);
				break;
			case "pause":
				await this.#pause(scope);
				break;
			case "drop":
				await this.#drop(scope);
				break;
			default: {
				const op: never = command.op;
				throw new Error(`Unknown goal op: ${String(op)}`);
			}
		}
		this.#assertSameTranscript(scope);
		return this.#state;
	}

	async runCommand(args: string, options?: GoalCommandOptions): Promise<GoalCommandResult> {
		const scope = this.#openScope(options ?? {});
		await this.settled();
		this.#assertInScope(scope);
		this.#assertCanEnter();
		const { sub, rest } = parseGoalSubcommand(args);
		const current = this.#session.getGoalModeState();
		const active = current?.enabled === true;
		const paused = !active && current?.goal.status === "paused";
		switch (sub) {
			case undefined:
				if (!rest) {
					if (current) return { message: formatGoalDetails(current) };
					throw new Error(
						"Usage: /goal <objective> | set <objective> | show | pause | resume | drop | budget <N|off>",
					);
				}
				if (active) throw new Error(GOAL_ALREADY_ACTIVE);
				return await this.#submitObjective(rest, current, scope);
			case "set":
				if (!rest) throw new Error("Usage: /goal set <objective>");
				return await this.#submitObjective(rest, current, scope);
			case "show":
				return { message: current ? formatGoalDetails(current) : "No goal set." };
			case "pause":
				if (!active) throw new Error("No active goal to pause.");
				await this.#pause(scope);
				return { message: "Goal paused." };
			case "resume":
				if (!paused) throw new Error("No paused goal to resume.");
				await this.#resume(scope);
				return { message: "Goal mode resumed." };
			case "drop":
				if (!current) throw new Error("No goal to drop.");
				await this.#drop(scope);
				return { message: "Goal dropped." };
			case "budget":
				return await this.#budget(current, rest, scope);
		}
	}

	#openScope(command?: GoalCommandOptions): GoalCommandScope {
		return {
			transcript: this.#session.sessionManager.getSessionId(),
			sessionGeneration: this.#session.sessionGeneration,
			abortGeneration: command?.abortGeneration ?? this.#hostAbortGeneration,
			command,
		};
	}

	#transcriptChanged(scope: GoalCommandScope): boolean {
		return (
			this.#session.sessionManager.getSessionId() !== scope.transcript ||
			this.#session.sessionGeneration !== scope.sessionGeneration
		);
	}

	#assertSameTranscript(scope: GoalCommandScope): void {
		if (this.#transcriptChanged(scope)) throw new Error(SESSION_CHANGED);
	}

	#assertInScope(scope: GoalCommandScope): void {
		this.#assertSameTranscript(scope);
		if (this.#hostAbortGeneration !== scope.abortGeneration) throw new Error("The goal command was aborted.");
		scope.command?.assertCurrent?.();
	}

	#isInScope(scope: GoalCommandScope): boolean {
		try {
			this.#assertInScope(scope);
			return true;
		} catch {
			return false;
		}
	}

	#mutationOptions(scope: GoalCommandScope) {
		return {
			assertCurrent: () => {
				if (scope.command) this.#assertInScope(scope);
				else this.#assertSameTranscript(scope);
			},
			onCommitted: scope.command?.onGoalCommitted,
		};
	}

	async #submitObjective(
		objective: string,
		current: GoalModeState | undefined,
		scope: GoalCommandScope,
	): Promise<GoalCommandResult> {
		const options = scope.command;
		if (current?.goal.status === "paused" && !current.enabled) throw new Error(GOAL_RESUME_FIRST);
		if (current?.mode === "exiting") {
			throw new Error("The previous goal is still finishing. Try again when the current turn ends.");
		}
		if (this.#session.isStreaming && !options?.queued) {
			throw new Error("The agent is busy. Send the command with a streamingBehavior, or wait for the turn to end.");
		}

		this.#firstTurnReservations.push(scope);
		let held = true;
		const release = () => {
			if (!held) return;
			held = false;
			this.#firstTurnReservations.splice(this.#firstTurnReservations.indexOf(scope), 1);
		};
		const input = { objective, ...this.#mutationOptions(scope) };
		try {
			options?.onFirstTurnReserved?.(release, input.assertCurrent);
			if (current?.enabled) {
				// A continuation from the old goal's turn must never lead the replacement goal.
				this.#continuationScheduled = false;
				this.#continuationGeneration++;
				await this.#session.goalRuntime.replaceGoal(input);
				input.assertCurrent();
				this.#resetContinuation();
				if (this.#session.isStreaming) {
					await this.#session.sendGoalModeContext({
						deliverAs: "steer",
						isCurrent: () => this.#isInScope(scope),
					});
				}
			} else {
				await this.#enter(() => this.#session.goalRuntime.createGoal(input), {
					scope,
					scheduleContinuation: false,
				});
			}
			input.assertCurrent();
			if (!options?.onFirstTurnReserved) release();
			return { prompt: objective };
		} catch (error) {
			release();
			throw error;
		}
	}

	async #budget(current: GoalModeState | undefined, raw: string, scope: GoalCommandScope): Promise<GoalCommandResult> {
		if (!current?.enabled) {
			throw new Error(
				current?.goal.status === "paused" ? "Resume the goal before adjusting the budget." : "No active goal.",
			);
		}
		if (current.goal.status === "complete") throw new Error("Goal is already complete.");
		if (!raw) throw new Error("Usage: /goal budget <N|off>");
		const budget = parseGoalBudget(raw);
		if (typeof budget === "object") throw new Error(budget.error);
		const mutation = this.#mutationOptions(scope);
		const canSteer = () => this.#isInScope(scope);
		await this.#session.goalRuntime.onBudgetMutated(budget, { ...mutation, canSteer });
		if (canSteer()) {
			this.#resetContinuation();
			this.#scheduleContinuation();
		}
		return { message: budget === undefined ? "Goal budget cleared." : `Goal budget set to ${budget}.` };
	}

	async #pause(scope: GoalCommandScope): Promise<void> {
		await this.#session.goalRuntime.pauseGoal(this.#mutationOptions(scope));
		this.#queueExit(async () => {
			if (!this.#transcriptChanged(scope)) await this.#exit();
		});
		await this.#exitTask;
	}

	async #drop(scope: GoalCommandScope): Promise<void> {
		await this.#session.goalRuntime.dropGoal(this.#mutationOptions(scope));
		await this.#exitTask;
	}

	#assertCanEnter(): void {
		if (!cfgGoalEnabled.get(this.#session.settings)) {
			throw new Error("Goal mode is disabled (goal.enabled).");
		}
		if (this.#session.getPlanModeState()?.enabled) {
			throw new Error("Exit plan mode before starting a goal.");
		}
		if (this.#session.restrictToolNames) {
			throw new Error("Goal mode is unavailable in a --no-tools session.");
		}
	}

	async #create(command: RpcGoalCommand, scope: GoalCommandScope): Promise<void> {
		this.#assertCanEnter();
		const objective = command.objective?.trim();
		if (!objective) throw new Error("objective is required when op=create");
		const tokenBudget = command.token_budget;
		if (tokenBudget !== undefined && (!Number.isInteger(tokenBudget) || tokenBudget <= 0)) {
			throw new Error("token_budget must be a positive integer when provided");
		}
		const current = this.#session.getGoalModeState();
		if (current?.enabled) throw new Error("A goal is already active. Drop it before creating another.");
		if (current?.goal.status === "paused") {
			throw new Error("Resume or drop the paused goal before creating another.");
		}
		await this.#enter(
			() => this.#session.goalRuntime.createGoal({ objective, tokenBudget, ...this.#mutationOptions(scope) }),
			{ scope },
		);
	}

	async #resume(scope: GoalCommandScope): Promise<void> {
		this.#assertCanEnter();
		const current = this.#session.getGoalModeState();
		if (current?.enabled) return;
		if (current?.goal.status !== "paused") throw new Error("No paused goal to resume.");
		await this.#enter(() => this.#session.goalRuntime.resumeGoal(this.#mutationOptions(scope)), { scope });
	}

	async #enter(
		start: () => Promise<GoalModeState>,
		{ scope, scheduleContinuation = true }: { scope: GoalCommandScope; scheduleContinuation?: boolean },
	): Promise<void> {
		await start();
		this.#assertSameTranscript(scope);
		const enabledTools = this.#session.getEnabledToolNames();
		const added = !enabledTools.includes("goal");
		if (added) {
			this.#goalToolAddedByMode = true;
			await this.#session.setActiveToolsByName([...enabledTools, "goal"]);
		}
		if (this.#transcriptChanged(scope) || !this.#session.getGoalModeState()) {
			// A drop or transcript change can finish while the tool update is still running.
			if (added && !this.#session.getGoalModeState()) {
				const liveTools = this.#session.getEnabledToolNames();
				this.#goalToolAddedByMode = false;
				if (liveTools.includes("goal"))
					await this.#session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
			}
			this.#assertSameTranscript(scope);
			throw new Error("The goal was dropped while it was being set up.");
		}
		if (this.#hostAbortGeneration !== scope.abortGeneration) return;
		this.#resetContinuation();
		if (this.#session.isStreaming) {
			await this.#session.sendGoalModeContext({
				deliverAs: "steer",
				isCurrent: () => this.#isInScope(scope),
			});
			return;
		}
		if (scheduleContinuation) this.#scheduleContinuation();
	}

	/** Undo only goal mode's own tool change, preserving the live roster. Idempotent. */
	async #exit(): Promise<void> {
		const ownedGoalTool = this.#goalToolAddedByMode;
		this.#goalToolAddedByMode = false;
		this.#resetContinuation();
		if (ownedGoalTool) {
			const liveTools = this.#session.getEnabledToolNames();
			if (liveTools.includes("goal")) {
				await this.#session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
			}
		}
	}

	/** Write the completion records into the current transcript and clear goal state. Synchronous. */
	#journalCompletion(): void {
		const state = this.#session.getGoalModeState();
		this.#session.setGoalModeState(undefined);
		this.#session.sessionManager.appendModeChange("none");
		this.#session.sessionManager.appendCustomEntry(GOAL_COMPLETED_CUSTOM_TYPE, {
			objective: state?.goal.objective,
			tokensUsed: state?.goal.tokensUsed,
			tokenBudget: state?.goal.tokenBudget,
			timeUsedSeconds: state?.goal.timeUsedSeconds,
		});
	}

	#resetContinuation(): void {
		this.#pendingContinuationTurns = 0;
		this.#previousContinuationActivity = undefined;
		this.#suppressContinuation = false;
		this.#hostStopped = false;
	}

	/**
	 * Leave the previous session's goal behind and restore a goal journaled in the
	 * current session (startup, new/switch/branch/open), mirroring the TUI's reattach.
	 * `preserveActiveGoal` keeps an active goal active (in-process session changes);
	 * without it an active goal is paused (startup, a resumed process).
	 * Queued behind any reconcile already running; resolves when this one has run.
	 * Never awaited from {@link beginSessionChange}: `onThreadResumed` notifies
	 * extensions, which may start another change.
	 */
	async reconcile(options?: { preserveActiveGoal?: boolean }): Promise<void> {
		this.#reconcilesPending++;
		const run = this.#reconcileTask.then(() => this.#reconcileOnce(options));
		this.#reconcileTask = run.catch(reportControllerError).finally(() => {
			this.#reconcilesPending--;
		});
		await run;
	}

	async #reconcileOnce(options: { preserveActiveGoal?: boolean } | undefined): Promise<void> {
		// Goal state and the goal tool belong to the session that set them; the
		// session itself keeps both across a switch, so clear them here first.
		this.#continuationScheduled = false;
		this.#continuationGeneration++;
		await this.#exitTask;
		await this.#exit();
		this.#session.setGoalModeState(undefined);
		const context = this.#session.sessionManager.buildSessionContext();
		const runtime = this.#session.goalRuntime;
		if (context.mode !== "goal" && context.mode !== "goal_paused") {
			runtime.clearAccounting();
			return;
		}
		const goal = cfgGoalEnabled.get(this.#session.settings) ? goalFromModeData(context.modeData) : undefined;
		if (!goal) {
			runtime.clearAccounting();
			this.#session.sessionManager.appendModeChange("none");
			return;
		}
		// A --no-tools session cannot run the goal; leave it journaled for a session that can.
		if (this.#session.restrictToolNames) {
			runtime.clearAccounting();
			return;
		}
		this.#session.setGoalModeState({ enabled: context.mode === "goal", mode: "active", goal });
		const restored = await runtime.onThreadResumed({ preserveActiveGoal: options?.preserveActiveGoal });
		if (!restored?.goal) return;
		const enabledTools = this.#session.getEnabledToolNames();
		this.#goalToolAddedByMode = !enabledTools.includes("goal");
		await this.#session.setActiveToolsByName([...new Set([...enabledTools, "goal"])]);
	}

	/**
	 * Feed session events. Must run before the RPC settle watcher observes the same
	 * event so a continuation is admitted before settlement is evaluated.
	 */
	observe(event: AgentSessionEvent): void {
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			// A host prompt re-arms continuation after a no-progress stop.
			this.#resetContinuation();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state?.goal.status === "dropped") {
				this.#queueExit(() => this.#exit());
			}
			return;
		}
		if (event.type !== "agent_end") return;
		if (this.#pendingContinuationTurns > 0) {
			this.#pendingContinuationTurns--;
			const activity = goalContinuationActivity(event.messages);
			this.#suppressContinuation = activity.length === 0 || activity === this.#previousContinuationActivity;
			this.#previousContinuationActivity = activity;
		} else {
			// As in the TUI: a turn that was not a goal continuation (a host prompt, a delivery
			// or job wake, an extension-triggered turn) re-arms after a no-progress stop.
			// A host abort stays in force (#hostStopped).
			this.#suppressContinuation = false;
			this.#previousContinuationActivity = undefined;
		}
		if (this.#session.getGoalModeState()?.mode === "exiting") {
			// Journal now, while the transcript is certainly the one that completed the
			// goal; only the tool-set restore is queued (a later reconcile also restores it).
			this.#journalCompletion();
			this.#queueExit(() => this.#exit());
			return;
		}
		this.#scheduleContinuation();
	}

	/**
	 * Whether goal continuation is wanted at all, independent of whether the session
	 * is momentarily busy. Every gate is read from the live session.
	 */
	#continuationWanted(): boolean {
		const session = this.#session;
		if (!cfgGoalContinuationModes.get(session.settings).includes(RPC_GOAL_CONTINUATION_MODE)) return false;
		if (this.#hostStopped || this.#suppressContinuation || session.isDisposed) return false;
		if (this.#firstTurnReservations.some(scope => !this.#transcriptChanged(scope))) return false;
		if (session.getPlanModeState()?.enabled) return false;
		const state = session.getGoalModeState();
		if (!state?.enabled || state.goal.status !== "active") return false;
		return true;
	}

	/**
	 * Decide at a yield to continue the goal; admit the continuation once the yielding
	 * run has fully unwound. While waiting, {@link continuationPending} is true, so no
	 * settle report calls the session settled. At admission every gate is re-read:
	 * an abort, disposal, pause, plan mode, or another turn starting meanwhile drops it.
	 */
	#scheduleContinuation(): void {
		if (this.#sessionChanges > 0) {
			// Held until the change ends; a same-session change resumes it.
			if (this.#continuationWanted()) this.#heldDuringChange = true;
			return;
		}
		if (this.#continuationScheduled || !this.#continuationWanted()) return;
		this.#continuationScheduled = true;
		const generation = this.#continuationGeneration;
		void (async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			const session = this.#session;
			await session.waitForIdle();
			// An extension command that outlives the run ends without an `agent_end` that would schedule this again.
			while (session.isExtensionCommandRunning && generation === this.#continuationGeneration) {
				await session.waitForAdmittedSubmissions();
				await session.waitForIdle();
			}
			if (!this.#continuationScheduled || generation !== this.#continuationGeneration) {
				this.#onContinuationDropped?.();
				return;
			}
			this.#continuationScheduled = false;
			// An open run counts even while it is paused on background jobs or subagents and nothing streams: it still
			// ends with its own agent_end, which counts the turn off and schedules the next continuation.
			const idle =
				!session.isStreaming &&
				!session.isRunActive &&
				!session.hasAdmittedSubmission &&
				session.queuedMessageCount === 0 &&
				!session.isSessionTransitioning;
			const prompt = idle && this.#continuationWanted() ? session.goalRuntime.buildContinuationPrompt() : undefined;
			if (!prompt) {
				this.#onContinuationDropped?.();
				return;
			}
			this.#pendingContinuationTurns++;
			const unclaim = () => {
				this.#pendingContinuationTurns = Math.max(0, this.#pendingContinuationTurns - 1);
				// No run follows, so nothing else will end this activity stretch.
				this.#onContinuationDropped?.();
			};
			// promptCustomMessage counts the submission as admitted synchronously, so every
			// settle report sees it from here on. A continuation that is refused or bails
			// before its run starts must neither stay counted nor withhold settlement.
			session.promptCustomMessage({ customType: "goal-continuation", content: prompt, display: false }).then(
				dispatched => {
					if (!dispatched) unclaim();
				},
				error => {
					unclaim();
					reportControllerError(error);
				},
			);
		})().catch(error => {
			this.#continuationScheduled = false;
			this.#onContinuationDropped?.();
			reportControllerError(error);
		});
	}
}

function reportControllerError(error: unknown): void {
	logger.warn("RPC goal controller failed", { error: error instanceof Error ? error.message : String(error) });
}
