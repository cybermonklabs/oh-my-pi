/**
 * A selection's preparation (INFRA-3570 design section 1, "Prepare"): async, may throw, and changes no state any
 * reader or observer can see. It reads the model's credential and metadata, the history the route and its contexts
 * need, picks the likely route and resolves it (`Agent.prepareModel`, which writes nothing), builds each context with a
 * read-only build that leaves the manager's cold cut where it is ({@link readRouteContext}), and drafts the records
 * and the settings values. Each value carries the dependency values it was computed from, captured in the same
 * synchronous step as the value ({@link captureDependencies}).
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	type ConfiguredThinkingLevel,
	clampThinkingLevelToCeiling,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import { frameDataBytesBudget } from "@oh-my-pi/snapcompact";
import { formatModelString, formatModelStringWithRouting } from "../../config/model-resolver";
import {
	type BuildSessionContextOptions,
	buildSessionContext,
	type ModelContextState,
	modelContextReducer,
} from "../session-context";
import { branchPath } from "../session-entries";
import type { RouteCandidate } from "../model-router";
import type { SessionManager, SessionManagerStateSnapshot } from "../session-manager";
import type { CommitPointHost } from "./commit-point";
import { captureDependencies } from "./dependencies";
import type {
	EffortChoice,
	JournalRevision,
	PreparedSelection,
	RouteContext,
	SelectionDependencies,
	SelectionIntent,
	SelectionRecordDraft,
} from "./types";
import type { EffortStateFields } from "./writers";

/** What a preparation reads from its commit point, as it stands when the preparation starts. */
export interface PrepareInputs {
	readonly host: CommitPointHost;
	readonly selectionGeneration: number;
	readonly explicitGeneration: number;
	readonly conversationGeneration: number;
	/**
	 * The open transition hold, when one holds the session's conversation. `adoption`: the transition's own adoption,
	 * which it stages into the conversation it moves to and never commits into the one found, so it is prepared for
	 * that destination alone.
	 */
	readonly hold:
		| { readonly identity: object; readonly foundRevision: JournalRevision; readonly adoption?: boolean }
		| undefined;
	/** The session's effort state as it stands when read: a `reapply` effort reads it in the preparation's last step. */
	readonly effortNow: () => EffortStateFields;
	/** The model the session requests as it stands when read: the model a choice of effort alone is fitted to. */
	readonly requestedNow: () => Model | undefined;
}

/**
 * The context of `manager`'s journal for `route`, built read-only: `measureOnly` leaves the cold cut where it is, so
 * a preparation moves nothing a reader sees. Its journal revision is read in the same step as the build. Its archive
 * frames take `route`'s own byte budget, as the session's own builds for a model do.
 */
export function readRouteContext(manager: SessionManager, route: Model): RouteContext {
	const context = manager.buildSessionContext({
		model: route,
		measureOnly: true,
		maxFrameDataBytes: frameDataBytesBudget(route),
	});
	return { route, messages: context.messages, builtFrom: manager.journalRevision() };
}

/**
 * The context of a manager state snapshot's journal for `route`, built read-only: the conversation a transition hold
 * found, as a selection committed during the hold needs it (design section 3, "A hold open"). The snapshot's entries
 * and leaf are the journal as the hold found it, so nothing a selection or the transition wrote since is in it, and
 * the build writes nothing. Of a journal that is not whole (a session read from its newest compaction on), the build
 * reads the entries from the cut on, bounded there as the manager's own read is: it throws when `route` reads an
 * entry before the cut, which the snapshot never read and cannot read.
 */
export function readSnapshotRouteContext(
	snapshot: SessionManagerStateSnapshot,
	route: Model,
	revision: JournalRevision,
	resolveFrameData: NonNullable<BuildSessionContextOptions["resolveFrameData"]>,
): RouteContext {
	const options: BuildSessionContextOptions = {
		model: route,
		journal: snapshot.journal,
		resolveFrameData,
		maxFrameDataBytes: frameDataBytesBudget(route),
	};
	if (snapshot.history === undefined) {
		const context = buildSessionContext(snapshot.entries, snapshot.leafId, undefined, options);
		return { route, messages: context.messages, builtFrom: revision };
	}
	// Every entry the snapshot holds is whole, and none from before the cut is among them: a bound at 0.
	const byId = new Map(snapshot.entries.map(entry => [entry.id, entry]));
	const leaf = snapshot.leafId === null ? undefined : byId.get(snapshot.leafId);
	const state: ModelContextState = { path: [], bound: 0 };
	for (const entry of leaf ? branchPath(leaf, byId) : []) modelContextReducer.step(state, entry, { onPath: true });
	const context = modelContextReducer.read(state, Date.now(), options);
	return { route, messages: context.messages, builtFrom: revision };
}

/**
 * How long a choice for `requested` holds: the earliest standing cooldown expiry among the candidates that choice
 * reads, with each candidate's own spelling and the route it serves on, `Infinity` when none of them is cooling. A
 * choice is committed before it, and prepares again after it ({@link SelectionDependencies.validUntilMs}).
 */
export function routeValidUntil(host: CommitPointHost, requested: Model | undefined): number {
	const candidates = requested ? host.routeCandidates(requested) : [];
	return host.modelRegistry.earliestCooldownEnd(
		candidates.flatMap(({ model, spelling, serving }) => [
			formatModelStringWithRouting(model),
			...(spelling !== undefined ? [spelling] : []),
			...(serving !== undefined ? [formatModelStringWithRouting(serving)] : []),
		]),
	);
}

/**
 * The effort `level` runs at on `route`: `auto` at its provisional level, a concrete level fitted to the route; both
 * under the session's effort `ceiling` (a task spawn's `task.maxEffort`), when it has one.
 */
export function effortFor(
	level: ConfiguredThinkingLevel | undefined,
	route: Model | undefined,
	ceiling?: Effort,
): Exclude<PreparedSelection["effort"], "keep"> {
	if (level === AUTO_THINKING) {
		return {
			level: clampThinkingLevelToCeiling(route, resolveProvisionalAutoLevel(route), ceiling),
			disableReasoning: false,
			configured: AUTO_THINKING,
		};
	}
	const resolved = resolveThinkingLevelForModel(route, clampThinkingLevelToCeiling(route, level, ceiling));
	return {
		level: toReasoningEffort(resolved),
		disableReasoning: shouldDisableReasoning(resolved),
		configured: resolved,
	};
}

/**
 * The effort a route candidate's own chain entry names (`provider/id:high`; an `:auto` entry starts at the level auto
 * thinking starts that model on), held to the session's effort `ceiling` and fitted to the candidate's model; undefined
 * when its entry names none, and the route runs at the session's effort.
 */
export function candidateRouteEffort(
	candidate: RouteCandidate,
	ceiling: Effort | undefined,
): PreparedSelection["routeEffort"] {
	const { model } = candidate;
	const named = candidate.autoThinking ? resolveProvisionalAutoLevel(model) : candidate.thinkingLevel;
	if (named === undefined) return undefined;
	const level = resolveThinkingLevelForModel(model, clampThinkingLevelToCeiling(model, named, ceiling));
	return { level: toReasoningEffort(level), disableReasoning: shouldDisableReasoning(level) };
}

function prepareEffort(
	choice: EffortChoice | undefined,
	route: Model | undefined,
	ceiling: Effort | undefined,
	now: EffortStateFields,
): PreparedSelection["effort"] {
	if (choice === undefined || choice.kind === "keep") return "keep";
	if (choice.kind === "reapply") {
		if (now.autoThinking) return effortFor(AUTO_THINKING, route, ceiling);
		return effortFor(automaticThinkingLevel(route, choice.preferredDefault ?? now.thinkingLevel), route, ceiling);
	}
	if (choice.kind === "snapshot") {
		const { snapshot } = choice;
		return {
			level: toReasoningEffort(snapshot.level),
			disableReasoning: shouldDisableReasoning(snapshot.level),
			configured: snapshot.auto ? AUTO_THINKING : snapshot.level,
		};
	}
	const effort = effortFor(choice.level, route, ceiling);
	// A selector is restored as the selector it is (`inherit` stays `inherit`); a new level is what it resolves to.
	return choice.kind === "selector" ? { ...effort, configured: choice.level } : effort;
}

function draftRecords(
	intent: SelectionIntent,
	requested: Model | undefined,
	effort: PreparedSelection["effort"],
	now: EffortStateFields,
): SelectionRecordDraft {
	const record = intent.record;
	if (record === undefined || record === "none") return {};
	if (record !== "derive") return record;
	// A reapplied effort that leaves the effort as it stands is no choice to record.
	const effortStays =
		effort !== "keep" &&
		intent.effort?.kind === "reapply" &&
		effort.configured === (now.autoThinking ? AUTO_THINKING : now.thinkingLevel) &&
		(effort.disableReasoning ? ThinkingLevel.Off : effort.level) === now.thinkingLevel;
	return {
		...(requested
			? {
					model: {
						selector: formatModelString(requested),
						role: intent.recordRole ?? intent.roles?.[0]?.role ?? "default",
					},
				}
			: {}),
		...(effort !== "keep" && !effortStays
			? {
					effort: {
						level: effort.disableReasoning ? ThinkingLevel.Off : effort.level,
						configured: effort.configured,
					},
				}
			: {}),
	};
}

/**
 * Prepare `intent` against the session as it stands. Throws (the caller answers `failed`, nothing changed) when the
 * model has no credential, its metadata or history cannot be read, the resolver throws, or a default effort is a
 * level no default can hold.
 */
export async function prepareSelection(inputs: PrepareInputs, intent: SelectionIntent): Promise<PreparedSelection> {
	const { host } = inputs;
	refuseDefaultEffort(intent);
	let requested: Model | undefined;
	let candidate: RouteCandidate | undefined;
	if (intent.model) {
		if (!host.modelRegistry.hasConfiguredAuth(intent.model)) {
			throw new Error(`No API key for ${intent.model.provider}/${intent.model.id}`);
		}
		const target = await host.modelRegistry.refreshSelectedModelMetadata(intent.model);
		requested = target;
		// The history the requested model and its likely route need: a route that needs history not read yet is read
		// too, and the route is chosen again over it. The choice that ends the loop follows the last read, in the step
		// below. A route's fit check can read history before the loaded cut: the manager loads it, and the choice reads
		// again.
		const read: Model[] = [target];
		await host.loadHistoryFor(read);
		for (;;) {
			candidate = (await host.sessionManager.withHistory(() => host.likelyRoute(target))) ?? { model: target };
			if (read.includes(candidate.model)) break;
			read.push(candidate.model);
			await host.loadHistoryFor(read);
		}
	}
	return finishPreparation(inputs, intent, requested, candidate);
}

/**
 * Prepare `intent`, which names no model (an effort, roles or a default effort alone), in the caller's synchronous
 * step: it reads no metadata, credential or history, so nothing it captures can change before a commit in the same
 * step. Throws as {@link prepareSelection} does; also when the intent names a model.
 */
export function prepareSelectionNow(inputs: PrepareInputs, intent: SelectionIntent): PreparedSelection {
	if (intent.model) throw new Error("A selection that names a model is prepared asynchronously");
	refuseDefaultEffort(intent);
	return finishPreparation(inputs, intent, undefined, undefined);
}

/**
 * Prepare the restore of a model this session prepared before (a tagged prewalk's withdrawal puts back the model it
 * left) in the caller's synchronous step. Its metadata is not read again: the model is restored as it was prepared.
 * `"needs-read"`, with nothing captured, when the session does not hold its whole history: the route choice and the
 * context build may then need older history, which only {@link prepareSelection} reads. Throws as
 * {@link prepareSelection} does for a missing credential, a resolver that throws, or a refused default effort.
 */
export function prepareRestoreNow(inputs: PrepareInputs, intent: SelectionIntent): PreparedSelection | "needs-read" {
	const { host } = inputs;
	const model = intent.model;
	if (!model) throw new Error("A restore names the model it puts back");
	if (!host.sessionManager.isHistoryLoaded()) return "needs-read";
	refuseDefaultEffort(intent);
	if (!host.modelRegistry.hasConfiguredAuth(model)) throw new Error(`No API key for ${model.provider}/${model.id}`);
	return finishPreparation(inputs, intent, model, host.likelyRoute(model) ?? { model });
}

function refuseDefaultEffort(intent: SelectionIntent): void {
	if (intent.defaultEffort === ThinkingLevel.Off || intent.defaultEffort === ThinkingLevel.Inherit) {
		throw new Error(`"${intent.defaultEffort}" cannot be the default thinking level`);
	}
}

/**
 * One synchronous step from the last route choice: the route's resolution, its contexts, and every value they were
 * computed from.
 */
function finishPreparation(
	inputs: PrepareInputs,
	intent: SelectionIntent,
	requested: Model | undefined,
	likely: RouteCandidate | undefined,
): PreparedSelection {
	const { host, hold } = inputs;
	const streaming = host.agent.state.isStreaming;
	const pendingModelReturn = host.pendingModelReturn();
	const deferred = requested && (streaming ? "streaming" : pendingModelReturn ? "model-return" : undefined);
	const registryRevision = host.modelRegistry.routeInputsRevision;
	const resolverRevision = host.agent.modelResolverRevision;
	const route = likely && host.agent.prepareModel(likely.model);
	const validUntilMs = routeValidUntil(host, requested);
	const contexts: PreparedSelection["contexts"] =
		route && !deferred
			? hold
				? {
						staged: host.buildRouteContext(route.resolved, "staged"),
						...(hold.adoption ? {} : { found: host.buildRouteContext(route.resolved, "found") }),
					}
				: { live: host.buildRouteContext(route.resolved, "live") }
			: {};
	const journals: SelectionDependencies["journals"] = [
		...(contexts.live ? [{ destination: "live" as const, revision: contexts.live.builtFrom }] : []),
		...(contexts.staged ? [{ destination: "staged" as const, revision: contexts.staged.builtFrom }] : []),
		...(contexts.found && hold ? [{ destination: "found" as const, revision: hold.foundRevision }] : []),
	];
	const now = inputs.effortNow();
	// A choice of effort alone is fitted to the requested model, as the session's level is that model's; the agent's
	// route takes it in the commit ({@link commitSelection}).
	const effortModel =
		route?.resolved ?? (requested ? host.agent.state.model : inputs.requestedNow()) ?? host.agent.state.model;
	const effort = prepareEffort(intent.effort, effortModel, host.effortCeiling?.(), now);
	const routeEffort = likely && candidateRouteEffort(likely, host.effortCeiling?.());
	return {
		intent,
		dependencies: captureDependencies({
			selectionGeneration: inputs.selectionGeneration,
			explicitGeneration: inputs.explicitGeneration,
			conversationGeneration: inputs.conversationGeneration,
			holdIdentity: hold?.identity,
			journals,
			registryRevision,
			resolverRevision,
			validUntilMs,
			streaming,
			pendingModelReturn,
		}),
		...(requested ? { requested: { model: requested, apiChosen: intent.apiChosen } } : {}),
		...(route ? { route } : {}),
		effort,
		contexts,
		records: draftRecords(intent, requested, effort, now),
		settings: {
			roles: intent.roles ?? [],
			...(intent.defaultEffort !== undefined ? { defaultEffort: intent.defaultEffort } : {}),
		},
		releasesHandoff: intent.selection !== "automatic",
		...(routeEffort ? { routeEffort } : {}),
		...(deferred ? { deferred } : {}),
	};
}
