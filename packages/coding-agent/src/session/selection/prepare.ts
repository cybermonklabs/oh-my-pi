/**
 * A selection's preparation (INFRA-3570 design section 1, "Prepare"): async, may throw, and changes no state any
 * reader or observer can see. It reads the model's credential and metadata, the history the route and its contexts
 * need, picks the likely route and resolves it (`Agent.prepareModel`, which writes nothing), builds each context with a
 * read-only build that leaves the manager's cold cut where it is ({@link readRouteContext}), and drafts the records
 * and the settings values. Each value carries the dependency values it was computed from, captured in the same
 * synchronous step as the value ({@link captureDependencies}).
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	toReasoningEffort,
} from "@oh-my-pi/pi-tui/thinking";
import { formatModelString, formatModelStringWithRouting } from "../../config/model-resolver";
import type { SessionManager } from "../session-manager";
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

/** What a preparation reads from its commit point, as it stands when the preparation starts. */
export interface PrepareInputs {
	readonly host: CommitPointHost;
	readonly selectionGeneration: number;
	readonly explicitGeneration: number;
	readonly conversationGeneration: number;
	/** The open transition hold, when one holds the session's conversation. */
	readonly hold: { readonly identity: object; readonly foundRevision: JournalRevision } | undefined;
}

/**
 * The context of `manager`'s journal for `route`, built read-only: `measureOnly` leaves the cold cut where it is, so
 * a preparation moves nothing a reader sees. Its journal revision is read in the same step as the build.
 */
export function readRouteContext(manager: SessionManager, route: Model): RouteContext {
	const context = manager.buildSessionContext({ model: route, measureOnly: true });
	return { route, messages: context.messages, builtFrom: manager.journalRevision() };
}

/** The effort `level` runs at on `route`: `auto` at its provisional level, a concrete level fitted to the route. */
export function effortFor(
	level: ConfiguredThinkingLevel | undefined,
	route: Model | undefined,
): Exclude<PreparedSelection["effort"], "keep"> {
	if (level === AUTO_THINKING) {
		return { level: resolveProvisionalAutoLevel(route), disableReasoning: false, configured: AUTO_THINKING };
	}
	const resolved = resolveThinkingLevelForModel(route, level);
	return {
		level: toReasoningEffort(resolved),
		disableReasoning: shouldDisableReasoning(resolved),
		configured: resolved,
	};
}

function prepareEffort(choice: EffortChoice | undefined, route: Model | undefined): PreparedSelection["effort"] {
	if (choice === undefined || choice.kind === "keep") return "keep";
	if (choice.kind === "snapshot") {
		const { snapshot } = choice;
		return {
			level: toReasoningEffort(snapshot.level),
			disableReasoning: shouldDisableReasoning(snapshot.level),
			configured: snapshot.auto ? AUTO_THINKING : snapshot.level,
		};
	}
	const effort = effortFor(choice.level, route);
	// A selector is restored as the selector it is (`inherit` stays `inherit`); a new level is what it resolves to.
	return choice.kind === "selector" ? { ...effort, configured: choice.level } : effort;
}

function draftRecords(
	intent: SelectionIntent,
	requested: Model | undefined,
	effort: PreparedSelection["effort"],
): SelectionRecordDraft {
	const record = intent.record;
	if (record === undefined || record === "none") return {};
	if (record !== "derive") return record;
	return {
		...(requested
			? { model: { selector: formatModelString(requested), role: intent.roles?.[0]?.role ?? "default" } }
			: {}),
		...(effort !== "keep"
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
	const { host, hold } = inputs;
	if (intent.defaultEffort === ThinkingLevel.Off || intent.defaultEffort === ThinkingLevel.Inherit) {
		throw new Error(`"${intent.defaultEffort}" cannot be the default thinking level`);
	}
	let requested: Model | undefined;
	let candidate: Model | undefined;
	if (intent.model) {
		if (!host.modelRegistry.hasConfiguredAuth(intent.model)) {
			throw new Error(`No API key for ${intent.model.provider}/${intent.model.id}`);
		}
		requested = await host.modelRegistry.refreshSelectedModelMetadata(intent.model);
		// The history the requested model and its likely route need: a route that needs history not read yet is read
		// too, and the route is chosen again over it. The choice that ends the loop follows the last read, in the step
		// below.
		const read: Model[] = [requested];
		await host.loadHistoryFor(read);
		for (;;) {
			candidate = host.likelyRoute(requested)?.model ?? requested;
			if (read.includes(candidate)) break;
			read.push(candidate);
			await host.loadHistoryFor(read);
		}
	}
	// One synchronous step from the last route choice: the route's resolution, its contexts, and every value they
	// were computed from.
	const streaming = host.agent.state.isStreaming;
	const pendingModelReturn = host.pendingModelReturn();
	const deferred = requested && (streaming ? "streaming" : pendingModelReturn ? "model-return" : undefined);
	const registryRevision = host.modelRegistry.routeInputsRevision;
	const resolverRevision = host.agent.modelResolverRevision;
	const route = candidate && host.agent.prepareModel(candidate);
	const candidates = requested ? host.routeCandidates(requested) : [];
	const validUntilMs = host.modelRegistry.earliestCooldownEnd(
		candidates.flatMap(({ model, spelling, serving }) => [
			formatModelStringWithRouting(model),
			...(spelling !== undefined ? [spelling] : []),
			...(serving !== undefined ? [formatModelStringWithRouting(serving)] : []),
		]),
	);
	const contexts: PreparedSelection["contexts"] =
		route && !deferred
			? hold
				? {
						staged: host.buildRouteContext(route.resolved, "staged"),
						found: host.buildRouteContext(route.resolved, "found"),
					}
				: { live: host.buildRouteContext(route.resolved, "live") }
			: {};
	const journals: SelectionDependencies["journals"] = [
		...(contexts.live ? [{ destination: "live" as const, revision: contexts.live.builtFrom }] : []),
		...(contexts.staged ? [{ destination: "staged" as const, revision: contexts.staged.builtFrom }] : []),
		...(contexts.found && hold ? [{ destination: "found" as const, revision: hold.foundRevision }] : []),
	];
	const effort = prepareEffort(intent.effort, route?.resolved ?? host.agent.state.model);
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
		records: draftRecords(intent, requested, effort),
		settings: {
			roles: intent.roles ?? [],
			...(intent.defaultEffort !== undefined ? { defaultEffort: intent.defaultEffort } : {}),
		},
		releasesHandoff: intent.selection !== "automatic",
		...(deferred ? { deferred } : {}),
	};
}
