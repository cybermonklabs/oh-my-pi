/**
 * The selection writers (INFRA-3570 design section 5): the only references to what a selection writes — the agent's
 * route install and effort setters, the requested-model state, the effort state, the selection records, the prewalk
 * hand-off release, the install of a route's context, and the selection settings writer. A session claims them once,
 * in its constructor ({@link claimSelectionWriters}), and hands them to its commit point alone.
 */
import { type Agent, type PreparedModel, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { mintCommitPointWriter, type SelectionSettingsWriter } from "../../config/selection-settings";
import type { Settings } from "../../config/settings";
import type { ThinkingSnapshot } from "../model-controls";
import type { SelectionRecords, SessionManager } from "../session-manager";
import { cfgDefaultThinkingLevel } from "../settings";
import type { PreparedSelection, RouteContext, SelectionRecordDraft } from "./types";

/** The session's requested model: what it asks for, which a fallback route may serve (moved out of AgentSession). */
export class RequestedModelWriter {
	#model: Model | undefined;
	#apiChosen: boolean | undefined;
	#routePending = false;

	/** The model the session requests; undefined before any selection. */
	get model(): Model | undefined {
		return this.#model;
	}

	/** Whether the selection named the model's API itself (a prewalk restore carries it). */
	get apiChosen(): boolean | undefined {
		return this.#apiChosen;
	}

	/** A selection requested a model whose route the next run still has to choose. */
	get routePending(): boolean {
		return this.#routePending;
	}

	set(model: Model | undefined, apiChosen: boolean | undefined): void {
		this.#model = model;
		this.#apiChosen = apiChosen;
	}

	setRoutePending(pending: boolean): void {
		this.#routePending = pending;
	}
}

/** The fields of the session's effort state ({@link EffortStateWriter}). */
export interface EffortStateFields {
	/** The effective level (`off` included); the provisional or resolved level while on `auto`. */
	readonly thinkingLevel: ThinkingLevel | undefined;
	/** The configured selector is `auto`: each user turn classifies its own level. */
	readonly autoThinking: boolean;
	readonly autoResolvedLevel: Effort | undefined;
	/** The level the last ordinary user turn on `auto` resolved, kept until a cut releases it. */
	readonly autoBaseLevel: Effort | undefined;
	/** A cut came after {@link autoBaseLevel} was resolved: the next user turn classifies again. */
	readonly autoBaseLevelReleased: boolean;
	/** The current turn's classification, kept as {@link autoBaseLevel} once the turn is sent. */
	readonly pendingAutoBaseLevel: Effort | undefined;
}

/**
 * The session's configured effort: the fields ModelControls keeps today (moved here in phase P4a), written only by
 * the commit point. A new choice resets the `auto` bookkeeping ({@link choose}); a snapshot restores all of it.
 */
export class EffortStateWriter {
	#fields: EffortStateFields = {
		thinkingLevel: undefined,
		autoThinking: false,
		autoResolvedLevel: undefined,
		autoBaseLevel: undefined,
		autoBaseLevelReleased: false,
		pendingAutoBaseLevel: undefined,
	};

	get fields(): EffortStateFields {
		return this.#fields;
	}

	/** The selector the session is configured with: `auto`, or the effective level. */
	get configured(): ConfiguredThinkingLevel | undefined {
		return this.#fields.autoThinking ? AUTO_THINKING : this.#fields.thinkingLevel;
	}

	/** A new choice: `configured` (`auto` or a level) at `effective`, with the `auto` bookkeeping started over. */
	choose(configured: ConfiguredThinkingLevel | undefined, effective: ThinkingLevel | undefined): void {
		this.#fields = {
			thinkingLevel: effective,
			autoThinking: configured === AUTO_THINKING,
			autoResolvedLevel: undefined,
			autoBaseLevel: undefined,
			autoBaseLevelReleased: false,
			pendingAutoBaseLevel: undefined,
		};
	}

	/** Writes the given fields, for the derivations that keep the configured selector (auto-thinking's per-turn level). */
	write(patch: Partial<EffortStateFields>): void {
		this.#fields = { ...this.#fields, ...patch };
	}

	snapshot(): ThinkingSnapshot {
		const fields = this.#fields;
		return {
			level: fields.thinkingLevel,
			auto: fields.autoThinking,
			resolved: fields.autoResolvedLevel,
			baseLevel: fields.autoBaseLevel,
			baseLevelReleased: fields.autoBaseLevelReleased,
		};
	}

	restore(snapshot: ThinkingSnapshot): void {
		this.#fields = {
			thinkingLevel: snapshot.level,
			autoThinking: snapshot.auto,
			autoResolvedLevel: snapshot.resolved,
			autoBaseLevel: snapshot.baseLevel,
			autoBaseLevelReleased: snapshot.baseLevelReleased,
			pendingAutoBaseLevel: undefined,
		};
	}
}

export interface SelectionWriters {
	/** `agent.installPrepared`, bound. */
	readonly installPrepared: (prepared: PreparedModel) => void;
	/** The agent's effort and reasoning flag, together. */
	readonly setRouteEffort: (effort: Effort | undefined, disableReasoning: boolean) => void;
	/** The configured-level fields moved out of ModelControls. */
	readonly effortState: EffortStateWriter;
	/** The requested model, its API choice and its pending route (moved out of AgentSession). */
	readonly requested: RequestedModelWriter;
	/** From `sessionManager.claimSelectionRecords()`. */
	readonly records: SelectionRecords;
	/** PrewalkCoordinator.releaseHandoff. */
	readonly releaseHandoff: () => void;
	/** Asserts `context.route` is the installed route, then replaces the agent's messages with the context's. */
	readonly installContext: (context: RouteContext) => void;
	readonly settings: SelectionSettingsWriter;
}

/** The agents and managers claimed so far: each serves one session's commit point. */
const claimedAgents = new WeakSet<Agent>();
const claimedManagers = new WeakSet<SessionManager>();

/**
 * Claims the selection writers of `agent` and `sessionManager`, once: the session calls it in its constructor and
 * hands the result to its commit point. Throws, and claims nothing, when this agent or this manager was claimed
 * before.
 */
export function claimSelectionWriters(args: {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	prewalk: { releaseHandoff(): void };
}): SelectionWriters {
	const { agent, sessionManager, prewalk } = args;
	if (claimedAgents.has(agent)) throw new Error("The selection writers of this agent were claimed before");
	if (claimedManagers.has(sessionManager)) {
		throw new Error("The selection writers of this session manager were claimed before");
	}
	const records = sessionManager.claimSelectionRecords();
	claimedAgents.add(agent);
	claimedManagers.add(sessionManager);
	return {
		installPrepared: prepared => agent.installPrepared(prepared),
		setRouteEffort: (effort, disableReasoning) => {
			agent.setThinkingLevel(effort);
			agent.setDisableReasoning(disableReasoning);
		},
		effortState: new EffortStateWriter(),
		requested: new RequestedModelWriter(),
		records,
		releaseHandoff: () => prewalk.releaseHandoff(),
		installContext: context => {
			if (context.route !== agent.state.model) {
				throw new Error("A context built for another route than the installed one cannot be installed");
			}
			agent.replaceMessages([...context.messages]);
		},
		settings: mintCommitPointWriter(),
	};
}

/**
 * Writes a selection's roles and default effort through `writer` (the commit's step, and a preset's settings-first
 * failure): each role in its scope, `undefined` clearing it; the default effort, `null` unsetting it.
 */
export function writeSelectionSettings(
	settings: Settings,
	writer: SelectionSettingsWriter,
	planned: PreparedSelection["settings"],
): void {
	for (const { role, value, scope } of planned.roles) {
		if (scope === "global") settings.setModelRole(writer, role, value);
		else if (value === undefined) settings.clearProjectModelRole(writer, role);
		else settings.setProjectModelRole(writer, role, value);
	}
	const defaultEffort = planned.defaultEffort;
	if (defaultEffort === null) cfgDefaultThinkingLevel.unsetWith(writer, settings);
	else if (defaultEffort !== undefined) {
		// Preparation refuses these two; no default holds them.
		if (defaultEffort === ThinkingLevel.Off || defaultEffort === ThinkingLevel.Inherit) {
			throw new Error(`"${defaultEffort}" cannot be the default thinking level`);
		}
		cfgDefaultThinkingLevel.write(writer, settings, defaultEffort);
	}
}

/** Appends a selection's records through the claimed `records`: the model change, then the effort change. */
export function appendSelectionRecords(records: SelectionRecords, draft: SelectionRecordDraft): void {
	if (draft.model) records.appendModelChange(draft.model.selector, draft.model.role, draft.model.fallback ?? false);
	if (draft.effort) records.appendThinkingLevelChange(draft.effort.level, draft.effort.configured);
}
