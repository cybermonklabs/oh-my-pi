import type { Agent, AgentMessage, AgentToolResult, AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { AutoPrewalkDecision } from "../auto-prewalk/classifier";
import { isSameServingRoute } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { LocalProtocolOptions } from "../internal-urls";
import { resolveApprovedPlan } from "../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile } from "../plan-mode/plan-files";
import type { PlanModeState } from "../plan-mode/state";
import planYoloHandoffPrompt from "../prompts/system/plan-yolo-handoff.md" with { type: "text" };
import prewalkChecklistPrompt from "../prompts/system/prewalk-checklist.md" with { type: "text" };
import prewalkContinuePrompt from "../prompts/system/prewalk-continue.md" with { type: "text" };
import prewalkPlanPrompt from "../prompts/system/prewalk-plan.md" with { type: "text" };
import { type ConfiguredThinkingLevel, prewalkWouldBeNoop } from "@oh-my-pi/pi-tui/thinking";
import { isMCPToolName } from "../tools/builtin-names";
import {
	replaceTabs,
	shortenEmbeddedPaths,
	shortenPath,
	TRUNCATE_LENGTHS,
	truncateToWidth,
} from "@oh-my-pi/pi-tui/render/render-utils";
import type { PlanProposalHandler } from "../tools/resolve";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import type { PlanYolo, Prewalk } from "./agent-session-types";
import { PREWALK_PLAN_MESSAGE_TYPE } from "./messages";
import { PREWALK_MODEL_CHANGE_ROLE } from "./session-entries";
import type { CommittedRoute, ConversationEdits } from "./selection";
import type { ServedSessionManager } from "./session-manager";
import { cfgPrewalkAuto } from "./settings";
const PREWALK_CONTINUE_MESSAGE_TYPE = "prewalk-continue";
const PREWALK_CHECKLIST_MESSAGE_TYPE = "prewalk-checklist";

/** Hidden plan steering is consumed within the live run and must not reappear after a context rebuild. */
export function isPrewalkPlanNudge(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === PREWALK_PLAN_MESSAGE_TYPE;
}
const PREWALK_ACTION_TOOLS: Record<string, true> = {
	edit: true,
	write: true,
};
const PLAN_YOLO_HANDOFF_MESSAGE_TYPE = "plan-yolo-handoff";

/**
 * Whether a completed tool result is the first workspace-mutating action that
 * arms the prewalk hand-off. A direct `edit`/`write` call counts unless the
 * write touched no files: a subagent messaging its parent through
 * `write agent://…`, a reply, or a background-work cancellation is
 * coordination, not implementation, and must not hand the plan off. A `write`
 * that dispatched an `xd://` device (e.g. `lsp`, `ast_edit`, `debug`)
 * counts only when the wrapped tool resolved to a `write`/`exec` approval tier.
 * Read-only device calls — LSP navigation, `debug` inspection, `ast_edit` on
 * internal URLs, help lookups — leave the tier `read` (or absent) and must not
 * switch the model mid-investigation (issue #7312). MCP approval stays
 * conservatively `write`, so an MCP tool the server declared read-only is
 * excluded through the hint the dispatch recorded for the tool that ran.
 */
function isPrewalkImplementationAction(result: ToolResultMessage): boolean {
	if (!PREWALK_ACTION_TOOLS[result.toolName]) return false;
	const details = result.details;
	if (!details || typeof details !== "object") return true;
	if ("touchesNoFiles" in details && details.touchesNoFiles === true) return false;
	// A direct filesystem edit/write carries no `xd://` dispatch metadata.
	if (!("xdev" in details) || !details.xdev) return true;
	const xdev = details.xdev;
	// Device dispatch: switch only on a genuine mutation tier. An absent tier
	// (help lookup, unresolved approval) declines the switch.
	if (typeof xdev !== "object" || !("tier" in xdev)) return false;
	if (xdev.tier !== "write" && xdev.tier !== "exec") return false;
	return !("readOnlyHint" in xdev && xdev.readOnlyHint === true);
}

/** Capabilities the prewalk coordinator borrows from its owning session. */
export interface PrewalkCoordinatorHost {
	/** Read the conversation here; edit it through {@link conversation}. */
	agent: Agent;
	/**
	 * The one path for an edit of the agent's conversation that keeps the session's selection (INFRA-3570 plan section
	 * 4): each replace moves the commit point's conversation generation.
	 */
	conversation: ConversationEdits;
	/** The session's manager: its selection records are its commit point's, so the record methods are not on it. */
	sessionManager: ServedSessionManager;
	settings: Settings;
	/** The session's requested model (not the temporary serving route), saved and restored across a hand-off. */
	model(): Model | undefined;
	/**
	 * The route serving now (the agent's model), which {@link model} hides: a fallback the router chose, or a route
	 * change the requested model still waits for, makes the two differ. Undefined when nothing serves yet.
	 */
	servingModel(): Model | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	/**
	 * The explicit generation of the session's commit point (`SessionCommitPoint.explicitGeneration`): an explicit
	 * selection's commit moves it, after its route install, and so does {@link endHandoffOwnership}. A tagged task
	 * owns the session only while it stays where the task captured it.
	 */
	explicitGeneration(): number;
	/**
	 * `/new` or the start of a new auto task ends an explicit choice's ownership of the session with no selection
	 * (`SessionCommitPoint.endHandoffOwnership`): the explicit generation moves.
	 */
	endHandoffOwnership(cause: "new-session" | "auto-task"): void;
	/**
	 * Whether the requested model's API is its chooser's own (a host's or a person's, not the catalog's), saved with
	 * the model across a hand-off: the catalog may agree with it while the hand-off runs and move again afterwards.
	 */
	requestedApiChosen(): boolean;
	resolveDefaultPrewalk(): Prewalk | undefined;
	/** Resolves `prewalk.autoTarget`; warns and returns undefined when it cannot be used. */
	resolveAutoPrewalkTarget(warn?: (message: string) => void): Prewalk | undefined;
	/** Judges a new task for `prewalk.auto`; undefined when there is nothing to judge. */
	classifyAutoPrewalk(request: string, signal: AbortSignal): Promise<AutoPrewalkDecision | undefined>;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	/**
	 * Selects `model` for this session only through its commit point, as an automatic choice decided when the call
	 * starts (its basis: a selection that commits while it prepares is the later choice, and this one answers
	 * `superseded` with nothing written). Throws when the selection fails (no credential, metadata, history or route);
	 * nothing is written then either. A committed selection answers its route ({@link PrewalkSelection}).
	 * `apiChosen` writes the model's API provenance ({@link requestedApiChosen}) into the selection itself rather than
	 * reading it from the catalog, so a restore carries the choice its chooser made even where the catalog agrees with
	 * it now; undefined reads the catalog. `restoreEffort` restores `thinkingLevel` as the selector it is (auto, or an
	 * inherited effort) in the selection's commit.
	 */
	selectModel(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { apiChosen?: boolean; restoreEffort?: boolean },
	): Promise<PrewalkSelection>;
	setActiveToolsByName(names: string[]): Promise<void>;
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
	): Promise<void>;
	getAllToolNames(): string[];
	getActiveToolNames(): string[];
	getEnabledToolNames(): string[];
	getMountedXdevToolNames(): string[];
	hasBuiltInTool(name: string): boolean;
	getPlanModeState(): PlanModeState | undefined;
	setPlanModeState(state: PlanModeState | undefined): void;
	getPlanReferencePath(): string;
	setPlanProposalHandler(handler: PlanProposalHandler | null): void;
	waitForSessionMessagePersistence(message: AgentMessage): Promise<void>;
	localProtocolOptions(): LocalProtocolOptions;
	/**
	 * Ends the run in flight at the boundary of its current turn and continues in a new run, whose route hook installs
	 * the hand-off target as its serving route without mutating the run that made the hand-off. `source` names the
	 * continuation.
	 */
	continueInNewRun(source: string): void;
}

/**
 * What a prewalk selection did ({@link PrewalkCoordinatorHost.selectModel}). Callers act on `committed`, whether its
 * route is installed or deferred to the next run (design section 1, "Outcome"): `route` is the commit's, and `served`
 * the route it installs, or the one it predicts for a deferred install (the model as the host prepared it and as the
 * agent adopts it, not the row asked for); undefined when the session serves none. `superseded`: a selection that
 * committed while this one prepared is the later choice; `cancelled`: the caller's own veto. Neither wrote anything.
 */
export type PrewalkSelection =
	| { readonly kind: "committed"; readonly route: CommittedRoute; readonly served: Model | undefined }
	| { readonly kind: "superseded" | "cancelled" };

type AutoPrewalkMode = "off" | "suggest" | "on";

/** Initial state for prewalk and plan-yolo startup flows. */
export interface PrewalkCoordinatorOptions {
	prewalk?: Prewalk;
	planYolo?: PlanYolo;
	/** Keep `prewalk.auto` away from this session until `/new` (`--no-prewalk`). */
	suppressAutoPrewalk?: boolean;
}

/** The models around a completed handoff, kept to return to the planning model. */
interface PrewalkHandoff {
	source: Model;
	sourceThinkingLevel: ConfiguredThinkingLevel | undefined;
	/** Whether `source`'s API was its chooser's own when the hand-off took it ({@link PrewalkCoordinatorHost.requestedApiChosen}). */
	sourceApiChosen: boolean;
	/** The route the hand-off asked for: the requested model it wrote. */
	target: Model;
	/**
	 * The route the hand-off got: what served once it was taken, which a host's model resolver may put on another
	 * API than the row {@link target} names. The session is still where the hand-off left it while this serves.
	 */
	effectiveTarget: Model;
	targetThinkingLevel: ConfiguredThinkingLevel | undefined;
	/** Armed by `prewalk.auto`: the handoff belongs to one task, so the next task returns to `source`. */
	auto: boolean;
}

/** The previous task's state; reading it does not retire any of it. */
export interface AutoPrewalkStart {
	/** The model to return to, with the API provenance it carried when the hand-off took it. */
	restore?: { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined; apiChosen: boolean };
	retiresArm: boolean;
	retiresPrevious: boolean;
	selectionIsCurrent(): boolean;
	ownsPrewalk(): boolean;
	isCurrent(): boolean;
	retire(): void;
}

interface AutoPrewalkDecisionPreparation {
	nudge?: AgentMessage;
	commit(): void;
}

/** Coordinates one-way model prewalks and automatic plan-yolo handoffs. */

/**
 * `superseded`: a model selection that published while the restart restored its planning model is the later choice,
 * so the restart wrote nothing and armed nothing.
 */
export type PrewalkRestartResult = "armed" | "reset" | "rejected" | "superseded";
export class PrewalkCoordinator {
	readonly #host: PrewalkCoordinatorHost;
	#prewalk: Prewalk | undefined;
	#planInjected = false;
	#continuePending = false;
	#todoSeen = false;
	#planYolo: PlanYolo | undefined;
	#planYoloPreviousNonMCPPresentation: { enabled: string[]; mounted: string[]; registered: string[] } | undefined;
	#planYoloArmed = false;
	#handoff: PrewalkHandoff | undefined;
	/** The pending arm `prewalk.auto` made, as opposed to a manual or configured one. */
	#autoArm: Prewalk | undefined;
	/** Session-local opt-out from auto-prewalk: `/prewalk off`, or `--no-prewalk` at startup. `/new` clears it. */
	#autoSuppressed: boolean;

	constructor(host: PrewalkCoordinatorHost, options: PrewalkCoordinatorOptions = {}) {
		this.#host = host;
		const prewalk = options.prewalk;
		const handoff = prewalk ? host.sessionManager.getSessionLocalModelChange() : undefined;
		// A revived session still on the serving route its recorded handoff switched to has spent this prewalk; one
		// that starts elsewhere — an explicit startup model, a fallback, or the same selector on another API or
		// upstream, which is another route — keeps the arm. The journal records a selector and no API, so it says
		// which recorded change this is; the live model says whether the session is on the route that change took.
		const target = prewalk ? `${prewalk.target.provider}/${prewalk.target.id}` : undefined;
		const current = host.model();
		const spent =
			prewalk !== undefined &&
			handoff?.role === PREWALK_MODEL_CHANGE_ROLE &&
			handoff.model === target &&
			current !== undefined &&
			isSameServingRoute(current, prewalk.target);
		this.#prewalk = spent ? undefined : prewalk;
		this.#planYolo = options.planYolo;
		this.#autoSuppressed = options.suppressAutoPrewalk === true;
	}

	/** Current prewalk target, if the one-way switch remains armed. */
	get state(): Prewalk | undefined {
		return this.#prewalk;
	}

	/** Whether the armed prewalk would perform a model or thinking-level handoff. */
	get willHandoff(): boolean {
		const prewalk = this.#prewalk;
		return prewalk !== undefined && !this.#isNoop(prewalk);
	}

	/**
	 * Whether `prewalk` would change nothing: the session sits on its target's serving route (another API or upstream
	 * is a real hand-off, {@link isSameServingRoute}) at the same effective effort ({@link prewalkWouldBeNoop}).
	 */
	#isNoop(prewalk: Prewalk): boolean {
		const current = this.#host.model();
		return (
			current !== undefined &&
			isSameServingRoute(current, prewalk.target) &&
			prewalkWouldBeNoop(current, this.#host.configuredThinkingLevel(), prewalk.target, prewalk.thinkingLevel)
		);
	}

	#clearPrewalkState(): void {
		this.#prewalk = undefined;
		this.#autoArm = undefined;
		this.#planInjected = false;
		this.#continuePending = false;
		this.#todoSeen = false;
	}

	/**
	 * An explicit selection owns the active model, even if its identity is unchanged: its commit ends the hand-off,
	 * after its route install, and moves the explicit generation itself ({@link PrewalkCoordinatorHost.explicitGeneration}).
	 */
	releaseHandoff(): void {
		this.#handoff = undefined;
	}

	/**
	 * `/new` or a new auto task ends the hand-off with no selection: the explicit generation moves, so a tagged task
	 * started before it neither withdraws nor records after it.
	 */
	#endHandoffOwnership(cause: "new-session" | "auto-task"): void {
		this.#handoff = undefined;
		this.#host.endHandoffOwnership(cause);
	}

	/** Retire the outgoing cycle and prepare a configured prewalk for a fresh main session. */
	async resetForNewSession(enabled: boolean): Promise<void> {
		const handoff = this.#handoff;
		this.#autoSuppressed = false;
		const restoreSource =
			handoff !== undefined &&
			(enabled || (handoff.auto && this.#autoMode() === "on")) &&
			this.#onHandoffTarget(handoff);
		this.#scrubPlanNudge(undefined, true);
		this.#clearPrewalkState();
		this.#endHandoffOwnership("new-session");
		// Best-effort: /new has already committed the transcript switch, so an
		// unusable planning model must not abort the rest of session setup.
		if (restoreSource) await this.#restoreSource(handoff);
		if (!enabled) return;
		const prewalk = this.#host.resolveDefaultPrewalk();
		if (!prewalk) return;
		if (this.#isNoop(prewalk)) {
			this.#disarmNoop(prewalk);
			return;
		}
		// Like startup, inject guidance at the first completed turn, not into an empty transcript.
		this.#prewalk = prewalk;
	}

	/**
	 * Whether the session still sits on the route and effort `handoff` switched to. Route identity, not the selector
	 * name ({@link isSameServingRoute}), and both routes: the requested one the next run will ask for, measured
	 * against the row the hand-off asked for ({@link PrewalkHandoff.target}), and the one serving now
	 * ({@link PrewalkCoordinatorHost.servingModel}), measured against the route the hand-off actually got
	 * ({@link PrewalkHandoff.effectiveTarget}, which a resolver may have put on another API than that row). A
	 * fallback or a route change the requested model still waits for leaves the session somewhere this hand-off
	 * never chose, where it stands down rather than overriding it, as it already does for an explicit selection,
	 * which releases the hand-off; a catalog re-description that keeps the route still counts, so the next task
	 * returns to its planning model, and a resolver that intentionally serves the target elsewhere still counts.
	 */
	#onHandoffTarget(handoff: PrewalkHandoff): boolean {
		const requested = this.#host.model();
		const serving = this.#host.servingModel();
		return (
			requested !== undefined &&
			isSameServingRoute(requested, handoff.target) &&
			(serving === undefined || isSameServingRoute(serving, handoff.effectiveTarget)) &&
			this.#host.configuredThinkingLevel() === handoff.targetThinkingLevel
		);
	}

	async #restoreSource(handoff: PrewalkHandoff): Promise<void> {
		try {
			// The catalog may have agreed with a chosen API while the hand-off ran: the choice is the source's, not
			// the row's that happened to match, so the selection itself carries it. Putting it back after the write
			// would leave the requested model without its provenance for the span of that write, which a discovery
			// landing started by the write's own `model_changed` already reads.
			// Temporary selection treats undefined as "keep/default"; restoration must preserve the original selector,
			// including auto or an explicitly inherited effort. The effort is part of the selection: it is restored in
			// the selection's commit, and not at all when a later selection stands.
			await this.#host.selectModel(handoff.source, handoff.sourceThinkingLevel, {
				apiChosen: handoff.sourceApiChosen,
				restoreEffort: true,
			});
		} catch (error) {
			this.#host.emitNotice(
				"warning",
				`Prewalk: could not restore ${handoff.source.provider}/${handoff.source.id}: ${error instanceof Error ? error.message : String(error)}`,
				"prewalk",
			);
		}
	}

	/** `/prewalk off`: keep auto-prewalk out of this session until `/new`. */
	suppressAuto(): void {
		this.#autoSuppressed = true;
	}

	/** Effective `prewalk.auto` mode: session opt-outs and plan mode (whose plan-file write would trip a handoff) turn it off. */
	#autoMode(): AutoPrewalkMode {
		if (this.#autoSuppressed || this.#host.getPlanModeState()?.enabled === true) return "off";
		return cfgPrewalkAuto.get(this.#host.settings);
	}

	/**
	 * Starts a new user task under `prewalk.auto: on`. An auto handoff belongs to the task that armed it, so the
	 * session returns to that task's planning model unless a later explicit selection took ownership. An auto arm
	 * the previous task never used is dropped so this task is judged on its own. Manual and configured arms stay.
	 */
	async beginAutoTask(): Promise<void> {
		if (this.#autoMode() !== "on") return;
		if (this.#autoArm && this.#autoArm === this.#prewalk) {
			this.#scrubPlanNudge(undefined, true);
			this.#clearPrewalkState();
		}
		const handoff = this.#handoff;
		if (!handoff?.auto) return;
		this.#endHandoffOwnership("auto-task");
		if (this.#onHandoffTarget(handoff)) await this.#restoreSource(handoff);
	}

	/** Capture the state a tagged task may retire at delivery, including same-value explicit selections. */
	captureAutoTask(): AutoPrewalkStart {
		const mode = this.#autoMode();
		const arm = this.#prewalk;
		const autoArm = this.#autoArm;
		const handoff = this.#handoff;
		const selection = this.#host.explicitGeneration();
		const model = this.#host.model();
		const effort = this.#host.configuredThinkingLevel();
		const retiresArm = mode === "on" && autoArm !== undefined && autoArm === arm;
		const retireHandoff = mode === "on" && handoff?.auto === true;
		const selectionIsCurrent = () => this.#host.explicitGeneration() === selection;
		const ownsPrewalk = () =>
			this.#autoMode() === mode &&
			this.#prewalk === arm &&
			this.#autoArm === autoArm &&
			this.#handoff === handoff &&
			selectionIsCurrent();
		const isCurrent = () =>
			ownsPrewalk() && this.#host.model() === model && this.#host.configuredThinkingLevel() === effort;
		return {
			restore:
				retireHandoff && this.#onHandoffTarget(handoff)
					? {
							model: handoff.source,
							thinkingLevel: handoff.sourceThinkingLevel,
							apiChosen: handoff.sourceApiChosen,
						}
					: undefined,
			retiresArm,
			retiresPrevious: retiresArm || retireHandoff,
			selectionIsCurrent,
			ownsPrewalk,
			isCurrent,
			retire: () => {
				if (!ownsPrewalk()) return;
				if (retiresArm) {
					this.#clearPrewalkState();
					this.#scrubPlanNudge(undefined, true);
				}
				if (retireHandoff && this.#handoff === handoff) this.#handoff = undefined;
			},
		};
	}

	/** An existing arm blocks a new task unless that task will retire it. */
	#canPrepareAuto(mode: AutoPrewalkMode, start?: AutoPrewalkStart): boolean {
		return mode !== "off" && (this.#prewalk === undefined || !!start?.retiresArm);
	}

	/**
	 * Whether starting a new user task ({@link beginAutoTask}) may move the model: back from an auto handoff the session
	 * still sits on.
	 */
	mayMoveModelForTask(): boolean {
		if (this.#autoMode() !== "on") return false;
		const handoff = this.#handoff;
		return handoff?.auto === true && this.#onHandoffTarget(handoff);
	}

	/**
	 * Starts judging a new user task. Undefined when auto-prewalk is off for this turn or an arm already owns it.
	 * Never rejects: a failed judgment resolves undefined, so the turn proceeds as if auto-prewalk were off.
	 */
	classifyAuto(
		request: string,
		signal: AbortSignal,
		start?: AutoPrewalkStart,
	): Promise<AutoPrewalkDecision | undefined> | undefined {
		if (!this.#canPrepareAuto(this.#autoMode(), start)) return undefined;
		return this.#host.classifyAutoPrewalk(request, signal).catch(error => {
			logger.debug("auto-prewalk: skipped after a failure", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		});
	}

	/**
	 * Applies a decision right before its task is dispatched; synchronous, so nothing can interleave before the
	 * request carries it. `suggest` reports the decision. Under `on`, a confident prewalk arms a handoff from the
	 * active model to the auto target and returns the plan nudge for the caller to deliver with the task.
	 */
	applyAuto(decision: AutoPrewalkDecision | undefined): AgentMessage | undefined {
		const prepared = this.prepareAuto(decision);
		prepared?.commit();
		return prepared?.nudge;
	}

	/** Render the nudge without applying the arm or sending a notice. */
	prepareAuto(
		decision: AutoPrewalkDecision | undefined,
		start?: AutoPrewalkStart,
	): AutoPrewalkDecisionPreparation | undefined {
		const mode = this.#autoMode();
		if (!decision || !this.#canPrepareAuto(mode, start)) return undefined;
		if (mode === "suggest" || !decision.arm) {
			const chance = decision.probabilities.prewalk.toFixed(2);
			const summary =
				decision.route !== "prewalk"
					? `${decision.route} (prewalk ${chance})`
					: decision.arm
						? `prewalk ${chance}`
						: `prewalk ${chance} (below threshold)`;
			return {
				commit: () => {
					if (mode === "suggest") this.#host.emitNotice("info", `Auto-prewalk: ${summary}`, "prewalk");
					else logger.debug("auto-prewalk: not armed", { decision: summary });
				},
			};
		}
		let warning: string | undefined;
		const target = this.#host.resolveAutoPrewalkTarget(message => {
			warning = message;
		});
		if (warning) {
			const message = warning;
			return { commit: () => this.#host.emitNotice("warning", message, "prewalk") };
		}
		// Already on the target: nothing to hand off, and nothing worth reporting on every task.
		if (!target || this.#isNoop(target)) return undefined;
		return {
			nudge: this.#planNudge(),
			commit: () => {
				if (this.#autoMode() !== "on" || this.#prewalk !== undefined || this.#isNoop(target)) return;
				this.#autoArm = target;
				this.#armPrewalk(target);
			},
		};
	}

	#disarmNoop(prewalk: Prewalk): void {
		this.#clearPrewalkState();
		this.#host.emitNotice(
			"info",
			`Prewalk: target ${prewalk.target.provider}/${prewalk.target.id} already matches the active model and thinking level; nothing to switch.`,
			"prewalk",
		);
	}

	/** Advances the one-way prewalk switch at a completed assistant-turn boundary. */
	async advanceAtTurnEnd(liveMessages: AgentMessage[], context: AgentTurnEndContext | undefined): Promise<void> {
		const prewalk = this.#prewalk;
		if (!prewalk || context?.message.role !== "assistant") return;
		if (this.#isNoop(prewalk)) {
			this.#scrubPlanNudge(liveMessages);
			this.#disarmNoop(prewalk);
			return;
		}
		if (context.toolResults.some(result => result.toolName === "todo" && !result.isError)) this.#todoSeen = true;

		const hasToolResults = context.toolResults.length > 0;
		if (this.#planInjected && hasToolResults) {
			this.#continuePending = true;
		} else if (this.#continuePending) {
			this.#continuePending = false;
			this.#host.agent.steer({
				role: "custom",
				customType: PREWALK_CONTINUE_MESSAGE_TYPE,
				content: prewalkContinuePrompt,
				attribution: "agent",
				display: false,
				timestamp: Date.now(),
			});
		}

		const todoGateOpen = this.#todoSeen || !this.#host.getActiveToolNames().includes("todo");
		const action = todoGateOpen
			? context.toolResults.find(result => isPrewalkImplementationAction(result))
			: undefined;
		if (!action) {
			if (!this.#planInjected) {
				this.#planInjected = true;
				this.#continuePending = true;
				this.#host.agent.steer(this.#planNudge());
				this.#host.emitNotice("info", "Prewalk: injected deep-plan nudge.", "prewalk");
			}
			return;
		}

		await this.#host.waitForSessionMessagePersistence(context.message);
		for (const toolResult of context.toolResults) {
			await this.#host.waitForSessionMessagePersistence(toolResult);
		}
		this.#scrubPlanNudge(liveMessages);
		const target = prewalk.target;
		if (this.#isNoop(prewalk)) {
			this.#disarmNoop(prewalk);
			return;
		}
		const source = this.#host.model();
		const sourceThinkingLevel = this.#host.configuredThinkingLevel();
		const sourceApiChosen = this.#host.requestedApiChosen();
		const auto = this.#autoArm === prewalk;
		const selected = await this.#host.selectModel(target, prewalk.thinkingLevel);
		// The one-way switch is spent either way.
		this.#clearPrewalkState();
		// A selection that committed while the handoff prepared is the later choice: the session stays on it, so there
		// is no handoff to record, announce, check or continue on. A committed one acts now, whether its route is
		// installed or deferred to the next run: that run, started below, installs it.
		if (selected.kind !== "committed") return;
		if (source) {
			this.#handoff = {
				source,
				sourceThinkingLevel,
				sourceApiChosen,
				target,
				// The route the hand-off got, as its commit answered for it: the preparation may re-read the target's
				// metadata and the host's resolver may answer with another API for what that preparation produced.
				// A run in flight installs nothing yet, so while one is going this is the route the commit predicts
				// for the target rather than an installed route, and the row the hand-off asked for is not it either.
				effectiveTarget: selected.served ?? target,
				targetThinkingLevel: this.#host.configuredThinkingLevel(),
				auto,
			};
		}
		this.#host.emitNotice(
			"info",
			`Prewalk: switched to ${target.provider}/${target.id} after first ${action.toolName} call.`,
			"prewalk",
		);
		this.#host.agent.steer({
			role: "custom",
			customType: PREWALK_CHECKLIST_MESSAGE_TYPE,
			content: prewalkChecklistPrompt,
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
		if (context.willContinue) this.#host.continueInNewRun("prewalk-handoff");
	}

	/** Drops a pending prewalk hand-off (e.g. `prewalk.enabled` turned off); no-op when none is armed. */
	disarm(): void {
		const active = this.#prewalk;
		if (!active) return;
		this.#scrubPlanNudge(undefined, true);
		this.#clearPrewalkState();
		this.#host.emitNotice(
			"info",
			`Prewalk: disarmed; staying on the active model instead of switching to ${active.target.provider}/${active.target.id}.`,
			"prewalk",
		);
	}

	/** Arms a prewalk immediately for an explicit slash-command request; it takes over a matching auto arm. */
	arm(target: Model, thinkingLevel?: ConfiguredThinkingLevel): boolean {
		const active = this.#prewalk;
		if (active) {
			this.#host.emitNotice(
				"info",
				`Prewalk: already armed for ${active.target.provider}/${active.target.id}, waiting for the first edit/write.`,
				"prewalk",
			);
			// The armed target is the model the handoff serves: a target resolved later on another API (the catalog
			// re-described the selector) is another route, not a match.
			const matches = isSameServingRoute(active.target, target) && active.thinkingLevel === thinkingLevel;
			if (matches) this.#autoArm = undefined;
			return matches;
		}
		const planMessage = this.#armPending(target, thinkingLevel);
		if (!planMessage) return false;
		this.#host.agent.steer(planMessage);
		return true;
	}

	/** Arms an inactive prewalk; returns the plan nudge for the caller to deliver, or undefined for a no-op target. */
	#armPending(target: Model, thinkingLevel: ConfiguredThinkingLevel | undefined): AgentMessage | undefined {
		const candidate = { target, thinkingLevel };
		if (this.#isNoop(candidate)) {
			this.#disarmNoop(candidate);
			return undefined;
		}
		this.#armPrewalk(candidate);
		return this.#planNudge();
	}

	#armPrewalk(candidate: Prewalk): void {
		const { target } = candidate;
		this.#prewalk = candidate;
		this.#planInjected = true;
		this.#continuePending = true;
		this.#todoSeen = false;
		this.#host.emitNotice(
			"info",
			`Prewalk: armed for ${target.provider}/${target.id} — will switch at the first edit/write once the todo list exists.`,
			"prewalk",
		);
	}

	#planNudge(): AgentMessage {
		return {
			role: "custom",
			customType: PREWALK_PLAN_MESSAGE_TYPE,
			content: prewalkPlanPrompt,
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	/**
	 * Restores the planning model and reuses or creates the requested one-shot handoff.
	 * A different active arm rejects the restart before the current model changes. A selection that publishes while
	 * the planning model is restored is the later choice: the restart then arms nothing (`superseded`).
	 */
	async restart(
		source: Model,
		sourceThinkingLevel: ConfiguredThinkingLevel | undefined,
		target: Model,
		targetThinkingLevel: ConfiguredThinkingLevel | undefined,
	): Promise<PrewalkRestartResult> {
		const active = this.#prewalk;
		if (active && (!isSameServingRoute(active.target, target) || active.thinkingLevel !== targetThinkingLevel)) {
			this.arm(target, targetThinkingLevel);
			return "rejected";
		}

		// The planning model goes back with the API provenance its chooser gave it, as the hand-off return does
		// ({@link #restoreSource}): without it the restore reads the catalog row, which drops a host's or a person's
		// own API choice for that selector. The live hand-off holds that provenance when it is this source's;
		// otherwise the session's own is it, while the session still asks for this route.
		const requested = this.#host.model();
		const apiChosen =
			this.#handoff && isSameServingRoute(this.#handoff.source, source)
				? this.#handoff.sourceApiChosen
				: requested !== undefined && isSameServingRoute(requested, source)
					? this.#host.requestedApiChosen()
					: undefined;
		// The restart answers for its selection's commit, installed or deferred to the next run: no route read after it.
		if ((await this.#host.selectModel(source, sourceThinkingLevel, { apiChosen })).kind !== "committed") {
			return "superseded";
		}
		if (!active) return this.arm(target, targetThinkingLevel) ? "armed" : "reset";
		if (this.#isNoop(active)) {
			this.#scrubPlanNudge();
			this.#disarmNoop(active);
			return "reset";
		}
		return "armed";
	}

	/** Lazily enables plan-yolo's plan phase before the first prompt is built. */
	async armPlanYoloIfNeeded(): Promise<void> {
		if (!this.#planYolo || this.#planYoloArmed) return;
		this.#planYoloArmed = true;
		const previousEnabledTools = this.#host.getEnabledToolNames();
		const previousMountedTools = this.#host.getMountedXdevToolNames();
		const previousRegisteredTools = this.#host.getAllToolNames();
		const previousPlanModeState = this.#host.getPlanModeState();
		const planModeState: PlanModeState = {
			enabled: true,
			planFilePath: this.#host.getPlanReferencePath() || "local://PLAN.md",
			workflow: "parallel",
		};
		// PlanYolo's injected write is a plan transport, not a user grant. Publish
		// plan mode before applying the tool set so SessionTools keeps an existing
		// device-only write restricted.
		this.#host.setPlanModeState(planModeState);
		// Only the built-in write carries the xd:// propose transport. A shadowing
		// extension `write` would answer every proposal as a file write and the plan
		// phase would never end (#14030), so it is left out of the plan tool set.
		const planTools = this.#host.hasBuiltInTool("write")
			? [...previousEnabledTools, "write"]
			: previousEnabledTools.filter(name => name !== "write");
		try {
			await this.#host.setActiveToolsByName([...new Set(planTools)]);
		} catch (error) {
			this.#host.setPlanModeState(previousPlanModeState);
			this.#planYoloArmed = false;
			throw error;
		}
		this.#planYoloPreviousNonMCPPresentation = {
			enabled: previousEnabledTools.filter(name => !isMCPToolName(name)),
			mounted: previousMountedTools.filter(name => !isMCPToolName(name)),
			registered: previousRegisteredTools,
		};
		this.#host.setPlanProposalHandler(title => this.#finalizePlanYoloProposal(title));
	}

	#scrubPlanNudge(liveMessages?: AgentMessage[], includeContinuation = false): void {
		if (liveMessages) {
			for (let index = liveMessages.length - 1; index >= 0; index--) {
				if (!isPrewalkPlanNudge(liveMessages[index])) continue;
				invalidateMessageCache(liveMessages[index]);
				liveMessages.splice(index, 1);
			}
		}
		const stateMessages = this.#host.agent.state.messages;
		const filtered = stateMessages.filter(message => !isPrewalkPlanNudge(message));
		if (filtered.length !== stateMessages.length) this.#host.conversation.replace(filtered, "plan-nudge");
		// Delivered continuations are persisted history; only pending ones can be canceled.
		const isPendingNudge = (message: AgentMessage): boolean =>
			isPrewalkPlanNudge(message) ||
			(includeContinuation && message.role === "custom" && message.customType === PREWALK_CONTINUE_MESSAGE_TYPE);
		const steering = this.#host.agent.peekSteeringQueue();
		if (steering.some(isPendingNudge)) {
			this.#host.agent.replaceQueue(
				"steering",
				steering.filter(message => !isPendingNudge(message)),
			);
		}
	}

	async #finalizePlanYoloProposal(title: string): Promise<AgentToolResult<unknown>> {
		const planYolo = this.#planYolo;
		const state = this.#host.getPlanModeState();
		if (!planYolo || !state?.enabled) throw new ToolError("Plan mode is not active.");
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url =>
				readPlanFile(url, {
					localProtocolOptions: this.#host.localProtocolOptions(),
					cwd: this.#host.sessionManager.getCwd(),
				}),
			listPlanFiles: () => listPlanFiles({ localProtocolOptions: this.#host.localProtocolOptions() }),
		});
		let autosavedPlan: string | null = null;
		try {
			autosavedPlan = await autosaveApprovedPlan({
				settings: this.#host.settings,
				cwd: this.#host.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent,
			});
			if (autosavedPlan) {
				const displayPath = truncateToWidth(replaceTabs(shortenPath(autosavedPlan)), TRUNCATE_LENGTHS.CONTENT);
				this.#host.emitNotice("info", `Plan autosaved to ${displayPath}.`, "plan-yolo");
			}
		} catch (error) {
			logger.warn("Failed to autosave approved plan", { error });
			const detail = truncateToWidth(
				shortenEmbeddedPaths(
					replaceTabs(error instanceof Error ? error.message : String(error))
						.replace(/[\r\n]+/g, " ")
						.trim(),
				),
				TRUNCATE_LENGTHS.CONTENT,
			);
			this.#host.emitNotice(
				"warning",
				`Plan autosave failed: ${detail} Continuing with implementation.`,
				"plan-yolo",
			);
		}
		this.#host.setPlanModeState(undefined);
		const previousPresentation = this.#planYoloPreviousNonMCPPresentation;
		try {
			if (previousPresentation) {
				await this.#host.restoreNonMCPToolPresentation(
					previousPresentation.enabled,
					previousPresentation.mounted,
					previousPresentation.registered,
				);
			}
		} catch (error) {
			this.#host.setPlanModeState(state);
			throw error;
		}
		this.#host.setPlanProposalHandler(null);
		this.#planYolo = undefined;
		this.#planYoloPreviousNonMCPPresentation = undefined;
		// A selection that committed while the executor model prepared is the later choice: the plan is approved
		// either way, and the model the session then requests implements it. The claim follows the selection's
		// commit, whether its route is installed or deferred to the executor's run.
		const switched = (await this.#host.selectModel(planYolo.target, planYolo.thinkingLevel)).kind === "committed";
		const implementer = switched ? planYolo.target : this.#host.model();
		const implementerLabel = implementer ? `${implementer.provider}/${implementer.id}` : "the current model";
		this.#host.emitNotice(
			"info",
			switched
				? `Plan-yolo: plan approved, switched to ${implementerLabel} to implement "${resolvedTitle}".`
				: `Plan-yolo: plan approved; a newer model selection stands, so ${implementerLabel} implements "${resolvedTitle}".`,
			"plan-yolo",
		);
		this.#host.agent.steer({
			role: "custom",
			customType: PLAN_YOLO_HANDOFF_MESSAGE_TYPE,
			content: prompt.render(planYoloHandoffPrompt, { planFilePath, title: resolvedTitle }),
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
		// The approval runs inside the proposal tool's call: the planner's run ends at this turn, and the executor
		// takes the implementation in a new run (as prewalk's first-write hand-off does).
		this.#host.continueInNewRun("plan-yolo-handoff");
		return {
			content: [
				{ type: "text", text: `Plan approved. Implementing now with ${implementer?.id ?? "the current model"}.` },
			],
			details: { planFilePath, title: resolvedTitle, planExists: true },
		};
	}
}
