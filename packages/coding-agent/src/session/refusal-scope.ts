import { AsyncLocalStorage } from "node:async_hooks";
import { addModelCallGuard, type Model, ModelCallRefusedError } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { modelKind } from "@oh-my-pi/pi-catalog/types";

/** The model fields the refusal skip reads. */
type RouteFamily = Pick<Model, "identity" | "api" | "kind">;

/**
 * Refusal handling for one operation: one logical request with its candidate and fallback walk (an agent
 * turn's response with its walk, a title, a memory completion, a compaction summary, a web search, a
 * judgment, an eval-bridge call, an advisor batch). After OpenAI refuses the operation's content with
 * `cyber_policy`, the operation sends it to no other OpenAI route, nor to a route whose family the catalog
 * cannot tell; it goes on to a candidate of another family if it has one, else it ends with the refusal.
 * Nothing outlives the operation: no timer, and nothing is shared with another operation or session.
 */
export interface RefusalScope {
	/** OpenAI refused this operation's content with `cyber_policy`. */
	openAiFamilyRefused: boolean;
}

const storage = new AsyncLocalStorage<RefusalScope>();

/** A fresh operation's refusal state. */
export function newRefusalScope(): RefusalScope {
	return { openAiFamilyRefused: false };
}

/**
 * The routes a `cyber_policy` refusal skips for the rest of its operation: an OpenAI model, whichever
 * provider serves it, and a chat model whose family the catalog cannot tell (OpenAI's Daybreak models, a
 * gateway's alias names), which could be OpenAI. A model of a known other family proceeds, and so do a web
 * search engine (kind `search`) and an on-device model (api `local-inference`): of no family the catalog
 * tells, they still never reach OpenAI.
 */
export function refusalSkipsRoute(model: RouteFamily): boolean {
	if (model.identity.class === "openai") return true;
	return model.identity.class === "unknown" && modelKind(model) !== "search" && model.api !== "local-inference";
}

/**
 * Runs `fn` as one operation, across its awaits and timers, in `scope` or a fresh scope. Call it only at an
 * operation's entry point (an agent turn, a title, a memory completion, a judgment, an eval call, a web search,
 * a compaction command, an advisor batch, a commit message, an image request, the cache warmer, auto-learn,
 * `/btw`, a branch summary): the scope it opens shadows whatever scope is active where it is called, so an
 * entry point started inside another operation (a timer, a turn a compaction lets go on) never inherits that
 * operation's refusal, and its own refusal never reaches it. A helper inside an operation opens no scope: it
 * reads its caller's ({@link activeRefusalScope}). An operation whose sends start from several places (an agent
 * turn's walk across its runs) passes the same `scope` to each.
 */
export function runInRefusalScope<T>(fn: () => T, scope: RefusalScope = newRefusalScope()): T {
	ensureRefusalGuard();
	return storage.run(scope, fn);
}

/**
 * Runs `fn` with no refusal scope active: a task the session schedules to run later (a continuation after a
 * compaction, an auto-continue, a queued drain) is detached from the operation it was scheduled from, so it
 * never inherits that operation's refusal. Model work inside it opens its own scope at its entry point.
 */
export function runOutsideRefusalScope<T>(fn: () => T): T {
	return storage.exit(fn);
}

/** The refusal state of the operation running here, or undefined outside every operation. */
export function activeRefusalScope(): RefusalScope | undefined {
	return storage.getStore();
}

/** Whether `scope` (the active one when not given) has OpenAI's refusal and so drops `model` from its walk. */
export function skipsForRefusal(model: RouteFamily, scope: RefusalScope | undefined = storage.getStore()): boolean {
	return scope?.openAiFamilyRefused === true && refusalSkipsRoute(model);
}

/**
 * The one candidate filter every walk takes its candidates through: yields each candidate in order unless
 * `scope` (the active one when not given) has OpenAI's refusal and the candidate's model is of a family it
 * skips. It is checked at each step, so a refusal from one candidate drops the later skipped-family ones before
 * they are tried: a walk never meets the send-time guard, which stays only as a backstop.
 */
export function* refusalFilteredCandidates<T>(
	candidates: Iterable<T>,
	modelOf: (candidate: T) => RouteFamily,
	scope: RefusalScope | undefined = storage.getStore(),
): Generator<T> {
	for (const candidate of candidates) {
		if (!skipsForRefusal(modelOf(candidate), scope)) yield candidate;
	}
}

const MESSAGE_PREFIX = "OpenAI refused this operation's content (cyber_policy); it is not sent to ";

/** Why the refusal guard skipped `model`. Names `cyber_policy`, so the skip is handled as the refusal it follows. */
export function refusalScopeMessage(model: Pick<Model, "provider" | "id">): string {
	return `${MESSAGE_PREFIX}${model.provider}/${model.id} or another OpenAI route.`;
}

function isSkippedCall(link: object): boolean {
	if (link instanceof ModelCallRefusedError) return true;
	const text =
		"errorMessage" in link && typeof link.errorMessage === "string"
			? link.errorMessage
			: "message" in link && typeof link.message === "string"
				? link.message
				: "";
	return text.startsWith(MESSAGE_PREFIX);
}

/**
 * Whether `outcome` is OpenAI's own `cyber_policy` refusal. A call a model-call guard refused names no
 * provider's judgment, the refusal guard's own skip included (which names the code), anywhere in its cause
 * chain.
 */
export function isProviderCyberPolicyRefusal(outcome: unknown): boolean {
	if (!AIError.isCyberPolicyRefusal(outcome)) return false;
	const seen = new Set<unknown>();
	for (let link: unknown = outcome; typeof link === "object" && link !== null && !seen.has(link);) {
		seen.add(link);
		if (isSkippedCall(link)) return false;
		link = "cause" in link ? link.cause : undefined;
	}
	return true;
}

let guardRegistered = false;

/**
 * Enforces each operation's refusal state at the process's model-call checkpoint (`addModelCallGuard` in
 * pi-ai), which every model call passes. It acts only inside a scope, and every scope is opened by
 * {@link runInRefusalScope}, which registers it first: so no entry point (a session, the standalone web-search
 * CLI, any later one) can run a scope the guard does not enforce, and the process holds exactly one
 * registration. A call outside every operation is never skipped.
 */
function ensureRefusalGuard(): void {
	if (guardRegistered) return;
	guardRegistered = true;
	addModelCallGuard({
		refuse: model => {
			const scope = storage.getStore();
			return scope?.openAiFamilyRefused && refusalSkipsRoute(model) ? refusalScopeMessage(model) : undefined;
		},
		// `settled` runs in the async context of the call it reports (pi-ai invokes it from a continuation the
		// call registered when it started, or from the call's own `catch`), so a late outcome arms the scope the
		// call started in, never the scope current when it settles. Only a refusal from a route the skip covers
		// arms it: another family's error that names the code does not.
		// The outcome is read first: only OpenAI's own `cyber_policy` refusal concerns the guard, and every other
		// outcome of every model call in the process passes through here untouched.
		settled: (model, outcome) => {
			const scope = storage.getStore();
			if (scope && isProviderCyberPolicyRefusal(outcome) && refusalSkipsRoute(model)) {
				scope.openAiFamilyRefused = true;
			}
		},
	});
}
