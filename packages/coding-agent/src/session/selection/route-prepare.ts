/**
 * The preparation of the route that serves one run (INFRA-3570 design section 3b, steps 1-3): async, may throw, and
 * changes nothing any reader or observer can see. Step 1 chooses and resolves the candidate (the router's answer; a
 * stop settles `refused`), step 2 builds the candidate's own context and its own request surface, and step 3 fits that
 * request against the candidate, compacting for the candidate when it does not fit and preparing again from step 2.
 * What the preparation captured is the key its commit validates against (`commitRoute`, `commit.ts`).
 */
import type { AgentRoutePreparation, AgentRouteRequest, AgentRouteStop, PreparedModel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import { formatModelStringWithRouting, isSameServingRoute } from "../../config/model-resolver";
import type { RouteCandidate } from "../model-router";
import type { RouteFitRequest } from "../session-maintenance";
import type { PreparedView } from "../session-tools";
import type { CommitPointHost } from "./commit-point";
import { captureDependencies } from "./dependencies";
import { routeValidUntil } from "./prepare";
import type { RouteContext, RouteReport, SelectionDependencies } from "./types";

/**
 * The request surface a candidate's request would carry ({@link SessionTools.prepareRequestSurface}): what its fit
 * counts (a `RouteFitRequest` view), the view inputs' revision it was prepared at, and its install.
 */
export type PreparedRouteView = PreparedView;

/** The router's answer for a run, as the session's own router gives it (step 1). */
export type RouteAnswer =
	/** `passedOver`: why the router passed over the routes before this one, the route change's reason. */
	| { readonly kind: "candidate"; readonly candidate: RouteCandidate; readonly passedOver: string | undefined }
	/** No route can serve yet: the run waits `ms` and asks again. */
	| { readonly kind: "wait"; readonly ms: number }
	/** No route can serve within the session's bound: the run ends with `stop` before any request. */
	| { readonly kind: "blocked"; readonly stop: AgentRouteStop }
	/** The run's signal aborted while the router answered: the run ends at its first boundary. */
	| { readonly kind: "aborted" };

/** What the session does after its commit installed or kept a run's route ({@link RouteHost.routeCommitted}). */
export interface RouteCommitted {
	readonly from: Model | undefined;
	readonly to: Model;
	/** The commit kept the route that was serving; only its effort could have changed. */
	readonly kept: boolean;
	/** The route serves what the session requests (no retry-fallback hop). */
	readonly toRequested: boolean;
	/** The request surface as the commit installed it, read after the commit's listeners ran. */
	readonly surfaceKept: () => boolean;
	/** Why the router passed over the routes before this one. */
	readonly passedOver: string | undefined;
	/** `run`: the run's route hook committed it; `idle`: the preflight between runs did. */
	readonly source: "run" | "idle";
}

/**
 * What the session gives its commit point for a run's route: the reads and writes of the route path that belong to
 * the session, around the preparation and the commit that own their order.
 */
export interface RouteHost {
	/** Step 1: the session's router answer for the run, with the turn's own tests of a candidate. */
	chooseRoute(request: AgentRouteRequest): Promise<RouteAnswer>;
	/** The effort `candidate` runs at: its chain entry's own level, else the session's level fitted to it. */
	candidateEffort(candidate: RouteCandidate): {
		readonly level: Effort | undefined;
		readonly disableReasoning: boolean;
	};
	/** The model the session requests now. */
	requestedModel(): Model | undefined;
	/** Step 2: the request surface a run on `candidate` would carry, published by the commit alone. */
	prepareRequestSurface(
		candidate: Model,
		from: Model | undefined,
		options: { readonly retryFallback: boolean },
	): Promise<PreparedRouteView>;
	/** Step 3: the fit of the prepared request against the candidate ({@link SessionMaintenance.fitRoute}). */
	fitRoute(request: RouteFitRequest, signal: AbortSignal): Promise<"fits" | "compacted" | "overflow">;
	/** In the commit's install step, before any write: what the request surface is now, for the refusal credit. */
	captureSurface(): () => boolean;
	/** In the commit's install step: the Model line a retry-fallback hop from `from` keeps. */
	keepModelLineForHop(from: Model | undefined): void;
	/**
	 * In the commit's drain, after every install: the route changed (`model_changed`). A run's route is no selection,
	 * so it counts as no model write a preparation compares.
	 */
	routeChanged(): void;
	/** The steps after a route commit (the recovery's attribution, the prewalk cache, the usage preflight). */
	routeCommitted(committed: RouteCommitted): void;
	/** A run's route was refused (a router stop, a candidate no compaction fits): the notice that says why. */
	routeRefused(stop: AgentRouteStop): void;
}

/**
 * One prepared route, the token the agent hands back to the commit ({@link AgentSessionRouteHook}). `kept` is the
 * route that is serving: nothing but its effort can change. `aborted` is a run whose signal aborted while the router
 * answered: the agent ends it before the commit, and the commit keeps the route.
 */
export interface PreparedRoute {
	/** The selection generation the preparation read: the one whose route report the commit settles. */
	readonly generation: number;
	readonly dependencies: SelectionDependencies;
	/** `run`: prepared for a run's route hook; `idle`: for the preflight between runs. */
	readonly source: "run" | "idle";
	/** The route serving when the preparation started. */
	readonly from: Model | undefined;
	readonly candidate: RouteCandidate;
	readonly route: PreparedModel;
	readonly effort: { readonly level: Effort | undefined; readonly disableReasoning: boolean };
	readonly kept: boolean;
	readonly toRequested: boolean;
	readonly context?: RouteContext;
	readonly view?: PreparedRouteView;
	readonly passedOver?: string;
	readonly aborted?: boolean;
}

/** The commit point's generations and its hold identity, as a route preparation captures them. */
export interface RouteBasis {
	readonly selectionGeneration: number;
	readonly explicitGeneration: number;
	readonly conversationGeneration: number;
	readonly holdIdentity: object | undefined;
}

/** What a route preparation reads of its commit point, as it stands when the preparation captures it. */
export interface RoutePrepareInputs {
	readonly host: CommitPointHost;
	readonly route: RouteHost;
	readonly source: "run" | "idle";
	/** The generations and the hold identity as they stand, read in the preparation's capturing step. */
	readonly basis: () => RouteBasis;
	/** Settles `generation`'s route report (a stop, a fault, a cancelled attempt); a settled report stays as it is. */
	readonly report: (generation: number, report: RouteReport) => void;
}

/**
 * How many times step 3's compaction sends the candidate back to step 2 before the route is refused: each pass
 * compacts for the candidate and moves the journal, so a history that still does not fit after four of them is one
 * no compaction fits.
 */
const MAX_FIT_PASSES = 4;

/** The stop a candidate whose prepared context no compaction fits ends the run with. */
export function contextOverflowStop(route: Model): AgentRouteStop {
	const toRoute = formatModelStringWithRouting(route);
	return {
		code: "context_overflow",
		reason: `The context does not fit ${toRoute}, compacted or not, so the turn ends without a request.`,
		retryable: false,
		route: toRoute,
	};
}

/**
 * Prepare the route that serves the run `request` belongs to (design section 3b, steps 1-3). Answers the agent's
 * preparation: a candidate to commit, a wait, or a stop that ends the run before any request (its report settles
 * `refused`). A throw in any step settles the report `failed` with its cause, with nothing installed, and is thrown
 * on: the run ends in its assistant error. A run whose signal aborted settles the report `cancelled`.
 */
export async function prepareRoute(
	inputs: RoutePrepareInputs,
	request: AgentRouteRequest,
): Promise<AgentRoutePreparation> {
	const generation = inputs.basis().selectionGeneration;
	let prepared: AgentRoutePreparation;
	try {
		prepared = await prepareRunRoute(inputs, request);
	} catch (error) {
		inputs.report(generation, { kind: "failed", cause: error });
		throw error;
	}
	// The agent ends a run whose signal aborted before the commit: the attempt that owned the report is cancelled.
	if ("kind" in prepared && request.signal.aborted) {
		inputs.report((prepared.token as PreparedRoute).generation, { kind: "cancelled" });
	}
	return prepared;
}

async function prepareRunRoute(inputs: RoutePrepareInputs, request: AgentRouteRequest): Promise<AgentRoutePreparation> {
	const { host, route } = inputs;
	const from = request.model;
	// Step 1: the router's answer, and one resolution of the candidate it names.
	const answer = await route.chooseRoute(request);
	if (answer.kind === "wait") return { wait: answer.ms };
	if (answer.kind === "aborted") {
		const basis = inputs.basis();
		const token: PreparedRoute = {
			generation: basis.selectionGeneration,
			dependencies: capture(inputs, basis, undefined, undefined, undefined),
			source: inputs.source,
			from,
			candidate: { model: from },
			route: host.agent.prepareModel(from, { resolved: true }),
			effort: {
				level: host.agent.state.thinkingLevel,
				disableReasoning: host.agent.state.disableReasoning === true,
			},
			kept: true,
			toRequested: true,
			aborted: true,
		};
		return { kind: "route", token };
	}
	if (answer.kind === "blocked") {
		route.routeRefused(answer.stop);
		inputs.report(inputs.basis().selectionGeneration, { kind: "refused", stop: answer.stop });
		return { blocked: answer.stop };
	}
	const token = await prepareCandidate(inputs, answer.candidate, from, answer.passedOver, request.signal);
	return "blocked" in token ? token : { kind: "route", token };
}

/**
 * The idle preflight's preparation (design section 1, "Outcome"): the route the next run will most likely take for
 * the requested model, the router's answer at once (no key read, no wait), prepared as a run's route is but with no
 * fit: the run that serves it fits what it sends. Undefined while a run is in flight, a model-return handoff waits for
 * the run that returns, or the session requests no model.
 */
export async function prepareServedRoute(inputs: RoutePrepareInputs): Promise<PreparedRoute | undefined> {
	const { host, route } = inputs;
	if (host.agent.state.isStreaming || host.pendingModelReturn()) return undefined;
	const requested = route.requestedModel();
	if (!requested) return undefined;
	// The pick reads the history before the cut when a fit check of its routes needs it.
	const candidate =
		(await host.sessionManager.withHistory(() => host.likelyRoute(requested))) ?? ({ model: requested } as const);
	if (host.agent.state.isStreaming || host.pendingModelReturn()) return undefined;
	const prepared = await prepareCandidate(inputs, candidate, host.agent.state.model, undefined, undefined);
	return "blocked" in prepared ? undefined : prepared;
}

/**
 * Steps 1 (the candidate's resolution), 2 and 3 for `candidate`: a kept route when it serves where the run sends now,
 * else its context, its request surface and, for a run (`signal`), their fit, prepared again after a compaction.
 */
async function prepareCandidate(
	inputs: RoutePrepareInputs,
	candidate: RouteCandidate,
	from: Model | undefined,
	passedOver: string | undefined,
	signal: AbortSignal | undefined,
): Promise<PreparedRoute | { blocked: AgentRouteStop }> {
	const { host, route } = inputs;
	const effort = route.candidateEffort(candidate);
	const prepared = host.agent.prepareModel(candidate.model);
	const requested = route.requestedModel();
	// The route serves what the session requests when a run of the requested model would send to it: the model the
	// agent adopts for it, its API included. A kept route is the one serving, compared the same way.
	const toRequested =
		requested !== undefined && isSameServingRoute(prepared.resolved, host.agent.resolveModel(requested));
	const shared = {
		source: inputs.source,
		from,
		candidate,
		route: prepared,
		effort,
		toRequested,
		...(passedOver !== undefined ? { passedOver } : {}),
	};
	if (from && isSameServingRoute(prepared.resolved, from)) {
		const basis = inputs.basis();
		return {
			...shared,
			generation: basis.selectionGeneration,
			dependencies: capture(inputs, basis, undefined, undefined, requested),
			kept: true,
		};
	}
	for (let pass = 0; ; pass++) {
		// Step 2: the candidate's own history, its own request surface and its own context, none of them published.
		await host.loadHistoryFor([prepared.resolved]);
		const view = await route.prepareRequestSurface(prepared.resolved, from, { retryFallback: !toRequested });
		// One synchronous step from here: the context, and every value it and the surface were computed from.
		const context = host.buildRouteContext(prepared.resolved, "live");
		const dependencies = capture(inputs, inputs.basis(), context, view, requested);
		const token: PreparedRoute = {
			...shared,
			generation: dependencies.selectionGeneration,
			dependencies,
			kept: false,
			context,
			view,
		};
		if (!signal) return token;
		// Step 3: the fit of that request against the candidate. A compaction for the candidate is its own commit on
		// the conversation, which rebuilds the context of the route still serving and moves the journal revision, so
		// the candidate goes back to step 2.
		const fit = await route.fitRoute({ candidate: prepared.resolved, context, view }, signal);
		if (fit === "fits") return token;
		if (fit === "compacted" && pass + 1 < MAX_FIT_PASSES) continue;
		// Nothing of the candidate is installed: the previous route and its context stay.
		const stop = contextOverflowStop(prepared.resolved);
		route.routeRefused(stop);
		inputs.report(dependencies.selectionGeneration, { kind: "refused", stop });
		return { blocked: stop };
	}
}

/** The key a prepared route is committed against: what the context and the surface were computed from. */
function capture(
	inputs: RoutePrepareInputs,
	basis: RouteBasis,
	context: RouteContext | undefined,
	view: PreparedRouteView | undefined,
	requested: Model | undefined,
): SelectionDependencies {
	const { host } = inputs;
	return captureDependencies({
		selectionGeneration: basis.selectionGeneration,
		explicitGeneration: basis.explicitGeneration,
		conversationGeneration: basis.conversationGeneration,
		holdIdentity: basis.holdIdentity,
		journals: context ? [{ destination: "live", revision: context.builtFrom }] : [],
		registryRevision: host.modelRegistry.routeInputsRevision,
		resolverRevision: host.agent.modelResolverRevision,
		validUntilMs: routeValidUntil(host, requested),
		streaming: host.agent.state.isStreaming,
		pendingModelReturn: host.pendingModelReturn(),
		...(view ? { viewInputsRevision: view.inputsRevision } : {}),
	});
}
