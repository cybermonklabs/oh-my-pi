/**
 * AgentLifecycleManager - Owns the idle → parked → revived lifecycle of
 * adopted subagents.
 *
 * The task executor hands a finished agent over via {@link AgentLifecycleManager.adopt};
 * from then on the manager arms a TTL timer whenever the agent goes `idle`,
 * parks it on expiry (disposes the live session, keeps the AgentRef +
 * sessionFile), and revives it on demand through
 * {@link AgentLifecycleManager.ensureLive}. Only this manager flips
 * `parked` ↔ `idle`. A killed (`aborted`) agent is revived the same way: its
 * transcript is still on disk, so ensureLive reopens it as a fresh `parked`
 * generation and cold-revives it.
 *
 * Park/dispose is gated against concurrent ensureLive/peer sends:
 * - A disposing session is never handed out.
 * - ensureLive during an in-flight park either cancels the park (session still
 *   live) or waits for detach+park and then revives.
 * - Concurrent ensureLive/park operations coalesce per id.
 *
 * Every adoption, park, and revival is bound to the exact {@link AgentRef} it
 * started from, so stale async work (a late finalizer, a cancelled initializer,
 * a superseded revive) can never clobber a newer same-id ref.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger, postmortem, untilAborted } from "@oh-my-pi/pi-utils";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { AgentSessionDisposeOptions, OwnedJobsEnd, SessionFinalUsage } from "../session/agent-session-types";
import { sessionJournalLiveness } from "../session/session-storage";
import { trackLateCleanup } from "../utils/late-cleanup";
import {
	type AgentRef,
	agentHasAncestor,
	type AgentRefExpectation,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	type RegistryEvent,
	refInstanceId,
	refSessionStorage,
} from "./agent-registry";
import { defaultSessionStorage, FileSessionStorage, type SessionStorage } from "../session/session-storage";
import { getAgentTombstonePath } from "./agent-tombstone";
import {
	bindRunningJournalName,
	type LiveJournalHolder,
	liveJournalRefusal,
	suppressedTranscriptNote,
} from "./persisted-agents";

/** Recreates a parked session. When `wait` aborts, the lifecycle no longer needs the worker held for its reply. */
export type AgentReviver = (expected: AgentRef, wait?: AbortSignal) => Promise<AgentSessionHandle>;

/** Where a request to reach an agent by name landed. */
export interface LiveAgentTarget {
	/** The live session the name reached. */
	session: AgentSessionHandle;
	/**
	 * The id that session is registered under. Not always the name asked for:
	 * the transcript a pane is running is that pane's own session, so peers
	 * that know it by its file name reach it under the id it runs as.
	 */
	agentId: string;
	/** Whether getting there rebuilt a parked transcript into a new session. */
	revived: boolean;
}

/** Options of {@link AgentLifecycleApi.ensureLiveTarget}. */
export interface LiveTargetOptions {
	/**
	 * Session-instance id the request is addressed to (an IRC send's `toInstance`). A parked or killed record
	 * whose id differs is not reopened or revived: the request fails, having touched nothing.
	 */
	instanceId?: string;
}

/**
 * A reviver kept as plain data: `reviver` called with the agent's own `state`. An adoption holds the
 * two, as fields of its own, for as long as its agent stays parked, so `reviver` MUST be a
 * module-level function shared by every agent it revives, never a closure (a closure keeps the scope
 * of the run that built it), and `state` holds only what the agent's transcript cannot: references to
 * objects the live process holds, and inputs the transcript must not or cannot keep whole (credential
 * values, a model that may carry a secret, a value JSON would change). The agent's other inputs are
 * read back from its transcript.
 */
export interface AgentReviveState<S = unknown> {
	// Method syntax: an `AgentReviveState<Inputs>` stands where an `AgentReviveState<unknown>` is expected.
	reviver(expected: AgentRef, state: S, wait?: AbortSignal): Promise<AgentSessionHandle>;
	/**
	 * Called once with `state` when the adoption stops holding it (released, replaced by a re-adopt, removed from
	 * the registry, forgotten, or refused), so whoever keeps what `state` names can let go of it. Module-level, as
	 * `reviver` is.
	 */
	dropped?(state: S): void;
	readonly state: S;
}

/** What an adoption revives its agent with: a closure, or plain data ({@link AgentReviveState}). */
export type AdoptedReviver = AgentReviver | AgentReviveState;

/** Runs `revive` for the parked ref `expected`. */
export function runReviver(
	revive: AdoptedReviver,
	expected: AgentRef,
	wait?: AbortSignal,
): Promise<AgentSessionHandle> {
	return typeof revive === "function" ? revive(expected, wait) : revive.reviver(expected, revive.state, wait);
}

/**
 * Thrown by a warm reviver when the newest revive inputs its agent's transcript holds are not its
 * last park's: there are none (a transcript written before they were recorded there), or they are
 * an earlier park's (a park whose write failed) or another subagent's (a seance fork's transcript
 * is a copy of its source's). The lifecycle then drops that reviver and revives the agent cold
 * from its persisted session contract, as it does an agent restored from disk.
 */
export class WarmReviveInputsMissingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WarmReviveInputsMissingError";
	}
}

const AGENT_RELEASE_GRACE_MS = 5000;

/**
 * How long {@link AgentLifecycleManager.reclaimDeadCorpse} waits for its reviver factories' answers: one deadline for
 * the whole check, from its first ask, so a factory that joins later gets the time left, never a fresh bound. A factory
 * reads the parked agent's transcript and, for a seance, first waits for the model catalog's background refresh, whose
 * provider fetches are each bounded by 15 s (`RUNTIME_DYNAMIC_MODEL_FETCH_TIMEOUT_MS`); twice that leaves the transcript
 * read room after a refresh that ran to its own bound. The spawn that asks holds the id's launch reservation while it
 * waits, so a factory still silent then ends the wait: it may yet find the agent revivable, so the parked agent keeps
 * the id and the spawn is refused with {@link ReviverFactoryUnansweredError}, which names that factory.
 */
export const RECLAIM_FACTORY_ANSWER_BOUND_MS = 30_000;

/** How long a reclaim waits before it says what it waits for ({@link CorpseReclaimOptions.onWait}). */
export const RECLAIM_WAIT_NOTICE_MS = 3_000;

/** What a reclaim still waits for, once it has waited {@link RECLAIM_WAIT_NOTICE_MS}. */
export interface ReclaimWait {
	/** The id the parked agent holds. */
	agentId: string;
	/** The reviver factories that have not answered yet. */
	factories: string[];
	/** The bound on the whole check, from its first ask ({@link RECLAIM_FACTORY_ANSWER_BOUND_MS}). */
	boundMs: number;
}

/** The progress line a spawn shows while a reclaim waits ({@link ReclaimWait}). */
export function reclaimWaitText(wait: ReclaimWait): string {
	return `waiting up to ${wait.boundMs / 1000} s for ${wait.factories.join(" and ")} to say whether parked agent ${wait.agentId} may revive`;
}

/** Options of {@link AgentLifecycleApi.reclaimDeadCorpseVerdict}. */
export interface CorpseReclaimOptions {
	/** The spawn's cancel: the reclaim stops waiting at once and keeps the parked agent, since no factory said none. */
	signal?: AbortSignal;
	/** Called from {@link RECLAIM_WAIT_NOTICE_MS} with the factories still silent, and again whenever that set changes. */
	onWait?: (wait: ReclaimWait) => void;
}

/**
 * How a spawn refused over a parked agent goes on: Vibe's runtime alone ends a parked agent ({@link
 * AgentLifecycleApi.abortParked}), so no user command frees the id while the agent's transcript is kept.
 */
const SPAWN_ELSEWHERE = "spawn under another id, since no user command frees the id of a parked agent";

/** That the reviver factories in `factories` did not say in time whether the parked agent can come back. */
function silentFactoriesPart(factories: readonly string[], boundMs: number): string {
	return `${factories.join(" and ")} did not answer within ${boundMs / 1000} s whether the parked agent that holds it can come back`;
}

/** Why a spawn's id stays with a parked agent whose reviver factories in `factories` did not answer in time. */
function silentFactoriesReason(factories: readonly string[], boundMs: number): string {
	return `${silentFactoriesPart(factories, boundMs)}; ${SPAWN_ELSEWHERE}`;
}

/** Why a reclaim the spawn cancelled kept the parked agent. */
const RECLAIM_CANCELLED =
	"the spawn was cancelled before every reviver factory said whether the parked agent that holds it can come back";

/**
 * The verdict of a reclaim that keeps a parked ref: each factory in `decisive` (one that can revive it, or that failed)
 * and the factories in `silent` (still silent at the deadline) named in the reason, and the first failure as the cause.
 */
function keptVerdict(
	id: string,
	sessionFile: string,
	decisive: readonly AskedFactory[],
	silent: readonly string[],
): CorpseVerdict {
	const parts: string[] = [];
	let cause: unknown;
	for (const { name, answer } of decisive) {
		if (answer?.kind === "revivable") parts.push(`${name} can revive the parked agent that holds it`);
		if (answer?.kind !== "failed") continue;
		// No answer: whether the ref can come back is unknown, and an unknown never reclaims.
		const { error } = answer;
		cause ??= error;
		const said = error instanceof Error ? error.message : String(error);
		parts.push(`${name} could not tell whether the parked agent that holds it can come back (${said})`);
		const nested = error instanceof Error ? error.cause : undefined;
		logger.warn("AgentLifecycleManager.reclaimDeadCorpse: kept the ref, its transcript gave no answer", {
			id,
			sessionFile,
			factory: name,
			error: said,
			...(nested !== undefined ? { cause: nested instanceof Error ? nested.message : String(nested) } : {}),
		});
	}
	if (silent.length > 0) {
		// A factory still silent may yet find the ref revivable: it is kept, and the spawn learns which.
		parts.push(silentFactoriesPart(silent, RECLAIM_FACTORY_ANSWER_BOUND_MS));
		logger.warn("AgentLifecycleManager.reclaimDeadCorpse: kept the ref, a reviver factory did not answer in time", {
			id,
			sessionFile,
			factories: silent,
			boundMs: RECLAIM_FACTORY_ANSWER_BOUND_MS,
		});
	}
	return {
		reclaimed: false,
		reason: `${parts.join("; ")}; ${SPAWN_ELSEWHERE}`,
		...(cause !== undefined ? { cause } : {}),
		...(decisive.length === 0 ? { silentFactories: [...silent] } : {}),
	};
}

/** What {@link AgentLifecycleApi.reclaimDeadCorpseVerdict} found. */
export interface CorpseVerdict {
	/** True when the corpse was unregistered. */
	reclaimed: boolean;
	/** Why a parked ref with a transcript was kept, in the words a spawn's refusal carries; absent for any other ref. */
	reason?: string;
	/** The error of the reviver factory that kept the ref, when one failed (a seance's unavailable model). */
	cause?: unknown;
	/** The reviver factories that did not answer within {@link RECLAIM_FACTORY_ANSWER_BOUND_MS}. */
	silentFactories?: string[];
}

/** How a spawn's refusal names the process-wide reviver factory ({@link ReviverFactoryUnansweredError}). */
const PROCESS_WIDE_REVIVER_FACTORY = "the process-wide reviver factory";

/** A reviver factory with the name a spawn's refusal gives it when it does not answer in time. */
interface NamedReviverFactory {
	readonly factory: PersistedSubagentReviverFactory;
	readonly name: string;
}

/** One reviver factory's answer to a reclaim. */
type ReviverFactoryAnswer = { kind: "revivable" } | { kind: "none" } | { kind: "failed"; error: unknown };

/**
 * A reviver factory a reclaim asked, with its answer once it lands (undefined while it is silent) and the time it
 * landed by the clock (`Date.now()`).
 */
interface AskedFactory {
	readonly name: string;
	answer: ReviverFactoryAnswer | undefined;
	answeredAt: number | undefined;
}

/** Ask `entry` whether `ref` can come back; its answer lands in the returned slot, and `rouse` wakes the reclaim. */
function askReviverFactory(entry: NamedReviverFactory, ref: AgentRef, rouse: () => void): AskedFactory {
	const slot: AskedFactory = { name: entry.name, answer: undefined, answeredAt: undefined };
	const land = (answer: ReviverFactoryAnswer) => {
		slot.answer = answer;
		slot.answeredAt = Date.now();
		rouse();
	};
	try {
		// A direct `then`: an answer lands one turn after its factory settles, ahead of a deadline that fires later.
		void entry.factory(ref).then(
			reviver => land(reviver ? { kind: "revivable" } : { kind: "none" }),
			(error: unknown) => land({ kind: "failed", error }),
		);
	} catch (error) {
		land({ kind: "failed", error });
	}
	return slot;
}

async function persistAgentTombstone(sessionFile: string, storage: SessionStorage): Promise<void> {
	const tombstone = getAgentTombstonePath(sessionFile);
	try {
		// The sidecar is a local file in every storage mode. When `storage` (the
		// one holding the transcript) keeps it as a row, the directory beside it
		// may not exist yet. Under file storage the transcript's own directory
		// holds it; a missing one means the transcript is gone, and the write
		// fails as it always has.
		if (!(storage instanceof FileSessionStorage)) {
			await fs.mkdir(path.dirname(tombstone), { recursive: true });
		}
		await fs.writeFile(tombstone, "", { encoding: "utf8", flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

/** Drop the kill marker of a reopened agent so later persisted scans list it as parked, not killed. */
async function removeAgentTombstone(id: string, sessionFile: string): Promise<void> {
	try {
		await fs.rm(getAgentTombstonePath(sessionFile), { force: true });
	} catch (error) {
		logger.warn("AgentLifecycleManager: failed to remove kill tombstone of reopened agent", {
			id,
			error: String(error),
		});
	}
}

/**
 * Builds a reviver for a `parked` ref restored from disk (Agent Hub scan,
 * collab mirror, resumed process) that carries a sessionFile but no in-memory
 * adoption. Returns undefined when the ref cannot be faithfully rebuilt (no
 * persisted session contract, or its workspace is gone). Injected from the
 * top-level session so this manager stays free of sdk/SessionManager imports.
 */
export type PersistedSubagentReviverFactory = (ref: AgentRef) => Promise<AgentReviver | undefined>;

/**
 * Constraints or a scoped reviver for one {@link AgentLifecycleApi.ensureLive} call.
 */
export interface ColdReviveOptions {
	reviverFactory?: PersistedSubagentReviverFactory;
	/** Restore must never follow a reused name to another journal or reopen a killed generation. */
	expectedSessionFile?: string;
	/** TTL of the cold-revived adoption; defaults to 0 (immediately re-parkable). */
	idleTtlMs?: number;
}

export interface AdoptOptions {
	/** TTL before an idle agent is parked. <= 0 disables parking. */
	idleTtlMs: number;
	/**
	 * Recreates a live AgentSession from the ref's sessionFile after parking. Kept for as long as the
	 * agent stays adopted: an adopter of many agents passes the plain-data form.
	 */
	revive?: AdoptedReviver;
	/**
	 * Releases resources that survive parking and end with the adoption. When `wait` aborts,
	 * the lifecycle stops holding the worker for the hook's reply.
	 */
	onRelease?: (wait?: AbortSignal) => Promise<void>;
	/**
	 * Lets go of what only a live agent needs, each time the agent parks: the text its job widget read
	 * while it ran, which the parent would otherwise hold for as long as the parked agent stays adopted.
	 * Runs once the ref is `parked` and its session is detached, before the session is disposed, so a reader
	 * of the agent's live state is never served from what the hook dropped; it must not throw and must not
	 * block. A revived agent starts without what the hook dropped.
	 */
	onPark?: () => void;
}

interface AdoptedAgent {
	ref: AgentRef;
	idleTtlMs: number;
	/**
	 * The adopted reviver, called with {@link reviveState}: a plain-data reviver's `reviver` and `state` held as two
	 * fields of the adoption, not in an object that pairs them, and a closure as the state of
	 * {@link reviveWithClosure}. Both `undefined` once the adoption holds no reviver.
	 */
	reviver?: HeldReviver;
	reviveState?: unknown;
	/** A plain-data reviver's {@link AgentReviveState.dropped}, until it is called with {@link reviveState}. */
	reviveDropped?: (state: unknown) => void;
	onRelease?: AdoptOptions["onRelease"];
	onPark?: AdoptOptions["onPark"];
	timer?: NodeJS.Timeout;
}

/** How an adoption holds every reviver: a function called with the parked ref and the adoption's revive state. */
type HeldReviver = (expected: AgentRef, state: unknown, wait?: AbortSignal) => Promise<AgentSessionHandle>;

/** The {@link HeldReviver} of a closure reviver, which an adoption keeps as its revive state. */
function reviveWithClosure(expected: AgentRef, revive: unknown, wait?: AbortSignal): Promise<AgentSessionHandle> {
	return (revive as AgentReviver)(expected, wait);
}

/** The {@link HeldReviver} an adoption holds for `revive`: {@link reviveWithClosure} for a closure, else its `reviver`. */
function heldReviver(revive: AdoptedReviver): HeldReviver {
	return typeof revive === "function" ? reviveWithClosure : revive.reviver;
}

/** The revive state an adoption holds for `revive`: the closure itself, else its `state`. */
function heldReviveState(revive: AdoptedReviver): unknown {
	return typeof revive === "function" ? revive : revive.state;
}

/** Whether `adopted` holds `reviver` with the revive state `state`. */
function holdsReviver(adopted: AdoptedAgent, reviver: HeldReviver, state: unknown): boolean {
	return adopted.reviver === reviver && adopted.reviveState === state;
}

/** Whether `ref` has reached the state a park leaves it in: no live session, and no longer running or idle. */
function isParkedAndDetached(ref: AgentRef): boolean {
	return ref.session === null && ref.status !== "running" && ref.status !== "idle";
}

/** Call a plain-data reviver's {@link AgentReviveState.dropped} hook with its state. */
function runReviveDropped(dropped: ((state: unknown) => void) | undefined, state: unknown): void {
	if (!dropped) return;
	try {
		dropped(state);
	} catch (error) {
		logger.warn("AgentLifecycleManager: a reviver's dropped hook failed", { error: String(error) });
	}
}

/** Tell the plain-data reviver of an adoption that was refused that nothing holds its state. */
function dropRefusedReviver(revive: AdoptedReviver | undefined): void {
	if (revive !== undefined && typeof revive !== "function") runReviveDropped(revive.dropped, revive.state);
}

/** Fire (at most once) the adoption's reviver-dropped hook. */
function dropReviver(adopted: AdoptedAgent | undefined): void {
	if (!adopted) return;
	const dropped = adopted.reviveDropped;
	adopted.reviveDropped = undefined;
	runReviveDropped(dropped, adopted.reviveState);
}

/** Make `adopted` let go of its reviver, keeping the adoption: its next revive is cold. */
function forgetAdoptedReviver(adopted: AdoptedAgent): void {
	clearTimeout(adopted.timer);
	adopted.timer = undefined;
	dropReviver(adopted);
	adopted.reviver = undefined;
	adopted.reviveState = undefined;
}

interface ParkInFlight {
	/** The exact ref this park was started for. */
	ref: AgentRef;
	/** Resolves when the park attempt finishes (success, cancel, or dispose error). */
	promise: Promise<void>;
	/** Cancel before the session is detached. Returns true if cancel took effect. */
	cancel: () => boolean;
	/** True once cancel() succeeded (ensureLive kept the live session). */
	cancelled: boolean;
	/** True once the live session has been detached and status is parked. */
	detached: boolean;
}

interface RevivingAgent {
	ref: AgentRef;
	promise: Promise<AgentSessionHandle>;
}

interface ReopeningAgent {
	/** The killed ref being reopened. */
	ref: AgentRef;
	/** Resolves to the fresh `parked` generation. */
	promise: Promise<AgentRef>;
}

/** How {@link AgentLifecycleApi.release} ends an agent. */
export interface AgentReleaseOptions {
	/**
	 * Explicit kill: keep a terminal `aborted` row and persist the kill marker. The kill stops
	 * the agent's own jobs, so their subagents end with it and `omp --restore` leaves them.
	 */
	tombstone?: boolean;
	/**
	 * Forwarded to the live session's dispose: the reason its `session_exit` record carries, and
	 * how its own jobs end. A kill (`tombstone`) stops them unless this names another end; any
	 * other release that names none cuts them off.
	 */
	dispose?: AgentSessionDisposeOptions;
}

/** How {@link AgentLifecycleApi.dispose} and {@link AgentLifecycleApi.releaseUnder} release the agents they end. */
export interface AgentLifecycleDisposeOptions {
	/** When the teardown stops waiting for a release; later ones go on as late cleanup. */
	deadlineAt?: number;
	/**
	 * How each agent's turn and own jobs end: cut off by default (the process exit), stopped
	 * when the process goes on ({@link AgentSessionDisposeOptions.ownedJobsEnd}).
	 */
	ownedJobsEnd?: OwnedJobsEnd;
}

/** Public surface of the process-global agent lifecycle, implemented locally on main and by a proxy in workers. */
export interface AgentLifecycleApi {
	/** Install the factory used to cold-revive `parked` refs restored from disk. */
	setPersistedSubagentReviverFactory(factory: PersistedSubagentReviverFactory, idleTtlMs: () => number): void;
	/**
	 * Add a factory a host scopes to one of its sessions, for a reclaim to ask; `name` names it in a spawn's refusal
	 * when it does not answer in time. Returns its removal.
	 */
	addSessionReviverFactory(factory: PersistedSubagentReviverFactory, name: string): () => void;
	/** Take ownership of a finished subagent and arm its idle TTL. */
	adopt(id: string, opts: AdoptOptions, expected?: AgentRefExpectation): void;
	/** True if the id is adopted (and still bound to `expected` when given). */
	has(id: string, expected?: AgentRefExpectation): boolean;
	/** Reclaim a parked corpse no factory that read its transcript can bring back, so a spawn can reuse its id. */
	reclaimDeadCorpse(id: string, expected: AgentRef): Promise<boolean>;
	/** {@link reclaimDeadCorpse}, with why a parked ref it kept stays (what a refused spawn says). */
	reclaimDeadCorpseVerdict(id: string, expected: AgentRef, options?: CorpseReclaimOptions): Promise<CorpseVerdict>;
	/** End a parked ref no revive can bring back: `aborted`, in one step with the check that no revive holds it. */
	abortParked(id: string, expected: AgentRef): Promise<boolean>;
	/** True when this lifecycle owns `registry` (identity comparison). */
	manages(registry: AgentRegistryApi): boolean;
	/** True while a park is disposing this agent's session. */
	isParking(id: string, expected?: AgentRefExpectation): boolean;
	/** True while a {@link release} of the agent is in flight. */
	isReleasing(id: string): boolean;
	/** Settles once no {@link release} of the agent is in flight; at once when none is. */
	whenReleased(id: string): Promise<void>;
	/** Dispose the live session of an adopted agent and mark it `parked`. */
	park(id: string): Promise<void>;
	/** Return the live session, reviving it if parked or killed (with `coldRevive` over the global factory when given). */
	ensureLive(id: string, coldRevive?: ColdReviveOptions): Promise<AgentSessionHandle>;
	/**
	 * {@link ensureLive}, with the id the request reached and whether a transcript was rebuilt; with
	 * `options.instanceId`, only for the record of that session instance.
	 */
	ensureLiveTarget(id: string, coldRevive?: ColdReviveOptions, options?: LiveTargetOptions): Promise<LiveAgentTarget>;
	/** Dispose if live and drop timers; `tombstone` keeps a terminal `aborted` row. */
	release(id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions): Promise<boolean>;
	/** Tear down every adopted agent at the process exit, as `options` says. */
	dispose(options?: AgentLifecycleDisposeOptions): Promise<void>;
	/**
	 * Release, as {@link dispose} releases each, every registered agent whose ancestry
	 * ({@link agentHasAncestor}) reaches `ancestorId`, also past a parent unregistered since, whatever
	 * its status: running, idle, parked, killed, or being revived or reopened. The lifecycle and every
	 * other agent go on.
	 */
	releaseUnder(ancestorId: string, options?: AgentLifecycleDisposeOptions): Promise<void>;
}

export class AgentLifecycleManager implements AgentLifecycleApi {
	static #global: AgentLifecycleManager | undefined;
	/** Lifecycle installed by a worker bootstrap; takes precedence over the local manager. */
	static #installed: AgentLifecycleApi | undefined;

	/** The installed lifecycle; lazily a local manager bound to {@link AgentRegistry.global}. */
	static global(): AgentLifecycleApi {
		if (AgentLifecycleManager.#installed) return AgentLifecycleManager.#installed;
		const current = AgentLifecycleManager.#global;
		if (current) {
			// The manager captures its registry at construction and subscribes to
			// it for the manager's lifetime. A test that swaps the global registry
			// (`AgentRegistry.resetGlobalForTests`) without also resetting this
			// manager would strand it on the dead instance: terminal transitions
			// (`release`) would mutate the old registry while consumers subscribe
			// to the new one, so `status_changed` never reaches them (issue #11432).
			// Rebind by retiring the stale manager and reconstructing against the
			// current global registry. In production the registry is never reset, so
			// this always short-circuits and the singleton is stable.
			if (current.#registry === AgentRegistry.global()) return current;
			current.#retire();
		}
		AgentLifecycleManager.#global = new AgentLifecycleManager();
		return AgentLifecycleManager.#global;
	}

	/** Install the process-global lifecycle. Worker bootstrap only. */
	static installGlobal(api: AgentLifecycleApi): void {
		AgentLifecycleManager.#installed = api;
	}

	/** Reset the global manager. Test-only. */
	static resetGlobalForTests(): void {
		const current = AgentLifecycleManager.#global;
		if (current) current.#retire();
		AgentLifecycleManager.#global = undefined;
		AgentLifecycleManager.#installed = undefined;
	}

	/** Detach from the registry and cancel every pending timer/park/revival. */
	#retire(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		for (const adopted of this.#adopted.values()) {
			clearTimeout(adopted.timer);
		}
		this.#adopted.clear();
		this.#revivals.clear();
		this.#reopens.clear();
		this.#parks.clear();
		this.#parkHooksAwaitingDetach.clear();
		this.#persistedReviverFactory = undefined;
		this.#sessionReviverFactories.clear();
	}

	readonly #registry: AgentRegistryApi;
	readonly #adopted = new Map<string, AdoptedAgent>();
	/**
	 * In-flight park attempts, each bound to the ref it started from. A park is
	 * cancelable until the live session is detached; after detach, ensureLive
	 * waits for the park and revives. A worker's death holds each agent it ran
	 * here, detached, until its thread has stopped ({@link parkUntil}).
	 */
	readonly #parks = new Map<string, ParkInFlight>();
	/**
	 * Parks begun by {@link parkUntil} whose caller had not detached the session yet, each bound to the ref it
	 * was begun for: their park hooks wait for that detach (see {@link AdoptOptions.onPark}).
	 */
	readonly #parkHooksAwaitingDetach = new Map<string, AgentRef>();
	/** In-flight revives, bound to the parked ref that initiated them, so concurrent {@link ensureLive} calls coalesce. */
	readonly #revivals = new Map<string, RevivingAgent>();
	/** In-flight reopens of killed refs, bound to the killed ref, so concurrent {@link ensureLive} calls coalesce. */
	readonly #reopens = new Map<string, ReopeningAgent>();
	/**
	 * Refs a {@link release} is ending, with how many releases of each are in flight: until they end, no
	 * revive may adopt one or attach a session to it. Keyed by ref, so a newer same-id generation stays revivable.
	 */
	readonly #releasing = new Map<AgentRef, number>();
	/** Waiters of {@link whenReleased}, per agent id, settled once no release of that id is left in flight. */
	readonly #releaseWaiters = new Map<string, PromiseWithResolvers<void>>();
	#unsubscribe: (() => void) | undefined;
	#persistedReviverFactory: PersistedSubagentReviverFactory | undefined;
	/**
	 * Factories hosts scoped to one of their sessions ({@link addSessionReviverFactory}); only
	 * {@link reclaimDeadCorpse} asks them.
	 */
	readonly #sessionReviverFactories = new Set<NamedReviverFactory>();
	/** Wakes each reclaim waiting on its factories, so it asks a factory installed meanwhile at once. */
	readonly #reclaimWaiters = new Set<() => void>();
	/** Resolves the TTL applied when a cold-revived ref is adopted on demand (read per revive). */
	#persistedReviveTtlMs: () => number = () => 0;
	/** Set once {@link dispose} runs; blocks late revivals from adopting into a torn-down manager. */
	#disposed = false;
	/** The process teardown deadline also ends holds taken by earlier parks, releases and revives. */
	readonly #teardown = new AbortController();
	#teardownAt = 0;

	constructor(registry: AgentRegistryApi = AgentRegistry.global()) {
		this.#registry = registry;
		this.#unsubscribe = registry.onChange(event => this.#onRegistryEvent(event));
	}

	/**
	 * Install the factory used to cold-revive `parked` refs restored from disk
	 * (Agent Hub scan, collab mirror, resumed process) — they carry a sessionFile
	 * but no adoption. Set by the top-level session, which owns the ambient deps
	 * (auth, models, MCP, artifacts) the factory needs at revive time. `idleTtlMs`
	 * is resolved per revive so a live `task.agentIdleTtlMs` change applies.
	 */
	setPersistedSubagentReviverFactory(factory: PersistedSubagentReviverFactory, idleTtlMs: () => number): void {
		this.#persistedReviverFactory = factory;
		this.#persistedReviveTtlMs = idleTtlMs;
		for (const rouse of this.#reclaimWaiters) rouse();
	}

	/**
	 * Add a reviver factory a host scopes to one of its sessions because it cannot install one process-wide (ACP hosts
	 * several top-level sessions in one process, each with its own auth, models and settings). This manager revives
	 * nothing through it: {@link reclaimDeadCorpse} asks it, with the process-wide one, whether a parked ref can come
	 * back, so a spawn never takes the id of an agent that session could revive. `name` names it in the refusal of a
	 * spawn it did not answer in time ({@link ReviverFactoryUnansweredError}). Returns its removal, for the end of the
	 * session.
	 */
	addSessionReviverFactory(factory: PersistedSubagentReviverFactory, name: string): () => void {
		const entry: NamedReviverFactory = { factory, name };
		this.#sessionReviverFactories.add(entry);
		for (const rouse of this.#reclaimWaiters) rouse();
		return () => {
			this.#sessionReviverFactories.delete(entry);
		};
	}

	/** Every reviver factory installed now: each session's, then the process-wide one. */
	#reviverFactories(): NamedReviverFactory[] {
		const factories = [...this.#sessionReviverFactories];
		const processWide = this.#persistedReviverFactory;
		if (processWide) factories.push({ factory: processWide, name: PROCESS_WIDE_REVIVER_FACTORY });
		return factories;
	}

	/**
	 * Take ownership of a finished subagent. Caller has already set registry
	 * status to "idle". Arms the TTL timer (idleTtlMs <= 0 adopts without one).
	 * When `expected` is given, the adoption is refused if the id no longer
	 * resolves to that ref (or that ref's session). A ref a {@link release} is
	 * ending (its run finalized while the release disposed its session) is not
	 * adopted: its release hook is called now, as late cleanup, without waiting
	 * for the release's dispose of its session. A hook whose run is still ending
	 * waits for that end before it releases what the end still uses.
	 */
	adopt(id: string, opts: AdoptOptions, expected?: AgentRefExpectation): void {
		if (id === MAIN_AGENT_ID) {
			dropRefusedReviver(opts.revive);
			return;
		}
		const ref = this.#registry.get(id);
		if (!ref || (expected !== undefined && ref !== expected && ref.session !== expected)) {
			logger.warn("AgentLifecycleManager.adopt: unknown or replaced agent id", { id });
			dropRefusedReviver(opts.revive);
			return;
		}
		if (this.#releasing.has(ref)) {
			dropRefusedReviver(opts.revive);
			if (opts.onRelease) trackLateCleanup(opts.onRelease(this.#teardown.signal), { id, resource: "adopted-agent" });
			return;
		}
		const existing = this.#adopted.get(id);
		clearTimeout(existing?.timer);
		const revive = opts.revive;
		const adopted: AdoptedAgent = {
			ref,
			idleTtlMs: opts.idleTtlMs,
			reviver: revive === undefined ? undefined : heldReviver(revive),
			reviveState: revive === undefined ? undefined : heldReviveState(revive),
			reviveDropped: revive === undefined || typeof revive === "function" ? undefined : revive.dropped,
			onRelease: opts.onRelease,
			onPark: opts.onPark,
		};
		dropReviver(existing);
		this.#adopted.set(id, adopted);
		this.#armTimer(id, adopted);
	}

	/**
	 * Drop `revive` from the adoption of `id` — a warm reviver whose host thread
	 * died with the agent's session. The adoption itself stays, so its
	 * `onRelease` (e.g. a retained isolation workspace) still runs at final
	 * release, and the next {@link ensureLive} cold-revives through the persisted
	 * reviver factory. Main-thread bridging only. Returns true when dropped.
	 */
	forgetReviver(id: string, revive: AdoptedReviver): boolean {
		const adopted = this.#adopted.get(id);
		if (!adopted || !holdsReviver(adopted, heldReviver(revive), heldReviveState(revive))) return false;
		forgetAdoptedReviver(adopted);
		return true;
	}

	/**
	 * {@link forgetReviver} for every adoption held by the plain-data `reviver` whose state `matches`: the warm
	 * revivers of a host thread that died, all at once. Main-thread bridging only.
	 */
	forgetRevivers<S>(reviver: AgentReviveState<S>["reviver"], matches: (state: S) => boolean): void {
		for (const adopted of this.#adopted.values()) {
			// The reviver is the state's own: an adoption holds the two together.
			if (adopted.reviver === reviver && matches(adopted.reviveState as S)) forgetAdoptedReviver(adopted);
		}
	}

	/** True if the id is adopted (parked or live) — and, when `expected` is given, still bound to that ref. */
	has(id: string, expected?: AgentRefExpectation): boolean {
		const adopted = this.#adopted.get(id);
		return Boolean(
			adopted && (expected === undefined || adopted.ref === expected || adopted.ref.session === expected),
		);
	}

	/**
	 * Reclaim a provably-dead parked corpse so a fresh spawn can reuse its id.
	 * Refuses live, adopted, in-flight, or cold-revivable refs. For a parked ref
	 * restored from disk, the reviver factories are consulted before removal
	 * because cold revivers are created lazily by {@link ensureLive}.
	 *
	 * Only an answer reclaims. A factory answers for a transcript it read: a
	 * reviver (the ref can come back) or none (its transcript holds no session
	 * contract, its run was isolated, or its workspace is gone). Every factory
	 * that can read the transcript is asked, the process-wide one and each one a
	 * host scoped to one of its sessions ({@link addSessionReviverFactory}), and
	 * the ref is reclaimed only when all of them answer none. The factories
	 * installed when the ref is freed are the ones that answered: one a session
	 * adds, or the process installs, while the others answer is asked too. A
	 * factory that fails gave no answer, whatever the failure (a read the store refused,
	 * `SessionReadConflictError`; a store that is down; a seance whose saved
	 * model is not available now; anything it could not place), and where no
	 * factory is installed there is none to ask: whether the ref can come back
	 * is then unknown, so it stays registered and the reason is logged. Each
	 * answer is awaited at most {@link RECLAIM_FACTORY_ANSWER_BOUND_MS}: a factory
	 * silent by then may yet find the agent revivable, so the ref stays and the
	 * verdict names it ({@link reclaimDeadCorpseVerdict}). A ref
	 * with no transcript has nothing any factory could revive it from.
	 *
	 * Only refs in the registry this manager owns are touched; the transcript
	 * stays readable at `history://<id>`. Returns true when the corpse was
	 * unregistered.
	 */
	async reclaimDeadCorpse(id: string, expected: AgentRef): Promise<boolean> {
		return (await this.reclaimDeadCorpseVerdict(id, expected)).reclaimed;
	}

	/**
	 * {@link reclaimDeadCorpse}, with why a parked ref it kept stays: what a refused spawn says ({@link spawnIdRefusal}).
	 * One deadline bounds the whole check ({@link RECLAIM_FACTORY_ANSWER_BOUND_MS}, from the first ask). A factory that
	 * can revive the ref, or that fails, decides at once: the ref is kept with that factory's reason and error, whatever
	 * the factories still silent would say. Only when every factory installed has answered none is the ref freed. An
	 * answer that lands at or after the deadline, by the clock, is late and counts as none given: the verdict never
	 * hangs on whether the deadline's timer or the answer runs first. A cancel (`options.signal`) ends the wait at once
	 * and keeps the ref, since no factory said none.
	 */
	async reclaimDeadCorpseVerdict(
		id: string,
		expected: AgentRef,
		options: CorpseReclaimOptions = {},
	): Promise<CorpseVerdict> {
		const held: CorpseVerdict = { reclaimed: false };
		const { signal, onWait } = options;
		const ref = this.#registry.get(id);
		if (ref !== expected || ref.status !== "parked" || ref.session) return held;
		if (this.#adopted.has(id) || this.#parks.has(id) || this.#revivals.has(id)) return held;
		if (signal?.aborted) return { reclaimed: false, reason: RECLAIM_CANCELLED };
		if (!ref.sessionFile) return { reclaimed: this.#registry.unregister(id, ref) };

		const asked = new Map<PersistedSubagentReviverFactory, AskedFactory>();
		let wake = Promise.withResolvers<void>();
		const rouse = () => wake.resolve();
		const deadlineAt = Date.now() + RECLAIM_FACTORY_ANSWER_BOUND_MS;
		let deadlinePassed = false;
		let noticed = false;
		let notifiedFor: string | undefined;
		const deadline = setTimeout(() => {
			deadlinePassed = true;
			rouse();
		}, RECLAIM_FACTORY_ANSWER_BOUND_MS);
		// The clock as well as the timer: a decisive answer that lands in the deadline's own turn, before the timer runs,
		// still names the factories the deadline leaves silent.
		const timedOut = () => deadlinePassed || Date.now() >= deadlineAt;
		const notice = setTimeout(() => {
			noticed = true;
			rouse();
		}, RECLAIM_WAIT_NOTICE_MS);
		signal?.addEventListener("abort", rouse, { once: true });
		this.#reclaimWaiters.add(rouse);
		try {
			for (;;) {
				// Every factory installed now that was not asked yet: all of them at first, then any a session added, or
				// the process installed, while the others were answering. It gets the time left before the deadline.
				for (const entry of this.#reviverFactories()) {
					if (!asked.has(entry.factory)) asked.set(entry.factory, askReviverFactory(entry, ref, rouse));
				}
				if (asked.size === 0) {
					// No factory can read the transcript (a host that installs none): no answer, and an unknown never reclaims.
					logger.warn(
						"AgentLifecycleManager.reclaimDeadCorpse: kept the ref, no reviver factory can read its transcript",
						{ id, sessionFile: ref.sessionFile },
					);
					return {
						reclaimed: false,
						reason: `no reviver factory is installed to read the transcript of the parked agent that holds it; ${SPAWN_ELSEWHERE}`,
					};
				}
				const slots = [...asked.values()];
				// An answer counts where it landed before the deadline, by the clock at its landing.
				const inTime = slots.filter(slot => slot.answeredAt !== undefined && slot.answeredAt < deadlineAt);
				const decisive = inTime.filter(slot => slot.answer?.kind !== "none");
				const silent = slots.filter(slot => !inTime.includes(slot)).map(slot => slot.name);
				if (decisive.length > 0) return keptVerdict(id, ref.sessionFile, decisive, timedOut() ? silent : []);
				if (signal?.aborted) return { reclaimed: false, reason: RECLAIM_CANCELLED };
				if (silent.length === 0) {
					// The factories awaited I/O; another lifecycle operation may now own or
					// have replaced this ref. Revalidate every reclaim invariant.
					if (this.#registry.get(id) !== ref || ref.status !== "parked" || ref.session) return held;
					if (this.#adopted.has(id) || this.#parks.has(id) || this.#revivals.has(id)) return held;
					// Nothing was awaited since this pass found no factory left to ask: every factory installed now
					// answered none.
					return { reclaimed: this.#registry.unregister(id, ref) };
				}
				if (timedOut()) return keptVerdict(id, ref.sessionFile, [], silent);
				const waitingFor = silent.join("\n");
				if (noticed && waitingFor !== notifiedFor) {
					notifiedFor = waitingFor;
					try {
						onWait?.({ agentId: id, factories: silent, boundMs: RECLAIM_FACTORY_ANSWER_BOUND_MS });
					} catch (error) {
						logger.warn("AgentLifecycleManager.reclaimDeadCorpse: the wait notice failed", {
							id,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				await wake.promise;
				wake = Promise.withResolvers<void>();
			}
		} finally {
			clearTimeout(deadline);
			clearTimeout(notice);
			signal?.removeEventListener("abort", rouse);
			this.#reclaimWaiters.delete(rouse);
		}
	}

	/**
	 * End a parked ref that no revive can bring back (a Vibe worker whose transcript holds no session contract), in one
	 * step with the last check: the ref must still be the registered, parked, sessionless ref, with no adoption, park
	 * or revive of it in flight. It then turns `aborted`, a killed ref, so no revive of the parked ref starts once this
	 * resolves true: a later {@link ensureLive} takes the reopen path of a killed ref, which rebuilds only a transcript
	 * that holds a session contract (main's manager checks and turns it in one synchronous step; a worker's proxy asks
	 * main). False, changing nothing, where any of that no longer holds.
	 */
	async abortParked(id: string, expected: AgentRef): Promise<boolean> {
		const ref = this.#registry.get(id);
		if (ref !== expected || ref.status !== "parked" || ref.session) return false;
		if (this.#adopted.has(id) || this.#parks.has(id) || this.#revivals.has(id)) return false;
		return this.#registry.setStatus(id, "aborted", ref);
	}

	/**
	 * True when this manager owns `registry` — i.e. its adopt/park/revive state
	 * describes that registry's refs. Lets a caller holding a specific registry
	 * (e.g. a custom-registry {@link IrcBus} that fell back to the global
	 * manager) skip lifecycle gating that would consult unrelated park state.
	 */
	manages(registry: AgentRegistryApi): boolean {
		return this.#registry === registry;
	}

	/**
	 * True while {@link park} is disposing this agent's session (lets dispose
	 * hooks distinguish park from teardown). False once the park is cancelled
	 * by ensureLive or after detach+dispose completes. When `expected` is
	 * given, only a park bound to that ref (or its session) counts.
	 */
	isParking(id: string, expected?: AgentRefExpectation): boolean {
		const park = this.#parks.get(id);
		return Boolean(
			park && !park.cancelled && (expected === undefined || park.ref === expected || park.ref.session === expected),
		);
	}

	/**
	 * True while a {@link release} of the agent `id` is in flight: from the moment it marks the ref as releasing, before
	 * it drops the agent's adoption if there is one, until it has ended. A release that took an adoption calls that
	 * adoption's release hook before it ends; one that took none calls no hook. Matched by id, not by the registered
	 * ref, which the released session's dispose may unregister while the release goes on; a release of an earlier ref
	 * of that id counts too.
	 */
	isReleasing(id: string): boolean {
		for (const ref of this.#releasing.keys()) {
			if (ref.id === id) return true;
		}
		return false;
	}

	/** Settles once no release of the agent `id` is left in flight ({@link isReleasing}); at once when none is. */
	whenReleased(id: string): Promise<void> {
		if (!this.isReleasing(id)) return Promise.resolve();
		let waiting = this.#releaseWaiters.get(id);
		if (!waiting) {
			waiting = Promise.withResolvers<void>();
			this.#releaseWaiters.set(id, waiting);
		}
		return waiting.promise;
	}

	/**
	 * Dispose the live session, detach it from the registry, and mark the
	 * agent `parked`. No-op unless the id is adopted and live.
	 *
	 * The session is detached (and status flipped to `parked`) *before*
	 * `session.dispose()` so concurrent {@link ensureLive}/peer sends never
	 * observe or inject into a disposing session. A concurrent ensureLive that
	 * arrives before detach cancels the park and keeps the live session.
	 */
	async park(id: string): Promise<void> {
		const existing = this.#parks.get(id);
		if (existing) return existing.promise;

		const adopted = this.#adopted.get(id);
		if (!adopted) return;
		const ref = this.#registry.get(id);
		if (!ref || adopted.ref !== ref) return;
		const session = ref.session;
		if (!session) return;

		if (adopted.timer) {
			clearTimeout(adopted.timer);
			adopted.timer = undefined;
		}

		let cancelled = false;
		const park: ParkInFlight = {
			ref,
			promise: undefined as unknown as Promise<void>,
			cancel: () => {
				// Cancel only before detach — once detached the old session is already
				// leaving the registry and must finish disposing.
				if (park.detached || cancelled) return cancelled;
				cancelled = true;
				park.cancelled = true;
				return true;
			},
			cancelled: false,
			detached: false,
		};

		park.promise = (async () => {
			try {
				// Yield so a same-tick ensureLive/hub-send can cancel before we
				// commit to dispose. Deterministic with Promise microtasks; no timers.
				await Promise.resolve();
				if (cancelled) return;

				// Re-check liveness: release/unregister/replace may have raced us.
				const live = this.#registry.get(id);
				if (live !== ref || !live.session || live.session !== session) return;
				if (this.#adopted.get(id)?.ref !== ref) return;

				// Preserve cost before detaching the only live source. The session usage
				// index includes off-transcript model calls; remove completed task-result
				// billing so child rows remain the sole owners of nested spend.
				try {
					const usage = session.sessionManager.getUsageStatistics();
					const directCost = usage.cost - usage.subagentCost;
					if (Number.isFinite(directCost) && directCost >= 0) {
						this.#registry.setHistory(id, { directCost }, ref.sessionFile ?? undefined);
					}
				} catch (error) {
					logger.debug("AgentLifecycleManager.park: cost snapshot failed", { id, error: String(error) });
				}

				// Commit: detach + parked *before* dispose so callers never see a
				// dying session via ref.session / idle status.
				park.detached = true;
				this.#registry.detachSession(id, ref);
				this.#registry.setStatus(id, "parked", ref);
				this.#firePark(id);

				// The run's final spend, as the dispose hands it off once the run drained (never on a drain deadline). A
				// session bridged from another thread carries it back in its dispose's reply.
				let finalCost: number | undefined;
				const onFinalUsage = (usage: SessionFinalUsage) => {
					finalCost = usage.cost - usage.subagentCost;
				};
				try {
					// A park happens while the process runs: it stops the agent's own jobs, so
					// their subagents end stopped and stay revivable, and `omp --restore` leaves
					// them. Only the process teardown cuts them off.
					await session.dispose({ ownedJobsEnd: "stop", onFinalUsage }, this.#teardown.signal);
				} catch (error) {
					logger.warn("AgentLifecycleManager.park: session dispose failed", { id, error: String(error) });
					finalCost = undefined;
				}
				// The registry settles the run (settleRunCost) only with that spend.
				if (finalCost !== undefined && Number.isFinite(finalCost) && finalCost >= 0) {
					this.#registry.settleRunCost(id, finalCost, ref);
				}
			} finally {
				// Only clear if we are still the in-flight entry: a later park replaces
				// us only after we resolved, a parkUntil also while we run.
				if (this.#parks.get(id) === park) this.#parks.delete(id);
			}
		})();

		this.#parks.set(id, park);
		return park.promise;
	}

	/**
	 * Hold `ref`, whose session ran on a thread that is ending (a subagent
	 * worker that died), as a park in flight until `ended` settles. The caller
	 * detaches the session and marks the ref `parked` (or `aborted`) at once,
	 * but the thread holds the agent's journal, its ownership lease, until it
	 * has stopped. Meanwhile {@link ensureLive} and {@link release} wait for
	 * this as for a park still disposing a detached session, so no revive
	 * probes the journal, or claims it, while the dead thread holds it: the
	 * probe would refuse the transcript as another process's live session, and
	 * the claim would move the revived session to a new file. A park already in
	 * flight for `id` ends first. Main thread only.
	 */
	parkUntil(id: string, ref: AgentRef, ended: Promise<void>): void {
		const prior = this.#parks.get(id);
		const park: ParkInFlight = {
			ref,
			promise: Promise.all([prior?.promise, ended]).then(
				() => {},
				() => {},
			),
			cancel: () => false,
			cancelled: false,
			detached: true,
		};
		this.#parks.set(id, park);
		// The caller detaches the session and marks the ref parked right after this call, so the agent is still
		// live as this returns: a hook fired here would drop what a live agent needs while a reader can still
		// reach it through the ref. It fires at the detach instead, and at the latest when the thread holding
		// the agent has ended, so a caller that never detaches still releases.
		if (isParkedAndDetached(ref)) this.#firePark(id);
		else {
			this.#parkHooksAwaitingDetach.set(id, ref);
			void park.promise.then(() => this.#fireParkAfterDetach(id, ref));
		}
		void park.promise.then(() => {
			if (this.#parks.get(id) === park) this.#parks.delete(id);
		});
	}

	/** Fires the park hook of a {@link parkUntil} park, once, when its ref is parked and detached. */
	#fireParkAfterDetach(id: string, ref: AgentRef): void {
		if (this.#parkHooksAwaitingDetach.get(id) !== ref) return;
		this.#parkHooksAwaitingDetach.delete(id);
		this.#firePark(id);
	}

	/**
	 * Tell the adoption of `id` that its agent no longer runs, so it can let go of what only a live agent
	 * needs (see {@link AdoptOptions.onPark}). A hook that throws is logged and parking goes on: the park
	 * is already committed when this runs.
	 */
	#firePark(id: string): void {
		const onPark = this.#adopted.get(id)?.onPark;
		if (!onPark) return;
		const failed = (error: unknown): void => {
			logger.warn("AgentLifecycleManager: a park hook failed", { id, error: String(error) });
		};
		try {
			// The adopter may be a session on another thread, whose hook is a function of that thread reached
			// over the RPC link: once the thread's link has closed — which is why the agent is parking — the
			// call gives a rejected promise instead of throwing. The park waits for no hook, so the rejection
			// is read here, under the agent it belongs to, rather than reaching the process unhandled.
			void Promise.resolve(onPark() as unknown).catch(failed);
		} catch (error) {
			failed(error);
		}
	}

	/**
	 * Return the live session, reviving from the sessionFile if parked or
	 * killed. Throws a plain Error if the id is unknown, or its transcript
	 * cannot be revived (no reviver, no session contract, workspace gone, or a
	 * live session holds its journal). Concurrent calls share one in-flight
	 * revive.
	 *
	 * Never returns a session that is mid-dispose: an in-flight park is either
	 * cancelled (session still live) or awaited to completion before revive.
	 *
	 * `coldRevive` lets a caller that cannot install one process-global
	 * {@link PersistedSubagentReviverFactory} (ACP hosts several concurrent
	 * top-level sessions, each with its own ambient auth/model/settings) supply
	 * a reviver scoped to this single call instead. It takes precedence over
	 * the global factory, for reopening a killed ref as well as for the cold
	 * revive, and is never persisted onto the manager.
	 */
	async ensureLive(id: string, coldRevive?: ColdReviveOptions): Promise<AgentSessionHandle> {
		return (await this.ensureLiveTarget(id, coldRevive)).session;
	}

	/**
	 * {@link ensureLive}, with where the request landed: a name can resolve to
	 * an agent registered under another id (the transcript a pane is running
	 * is that pane's session, not a peer of it), and a caller that reports
	 * delivery needs the id that actually received it and whether a transcript
	 * was rebuilt to get there.
	 */
	async ensureLiveTarget(
		id: string,
		coldRevive?: ColdReviveOptions,
		options?: LiveTargetOptions,
	): Promise<LiveAgentTarget> {
		const expectedFile = coldRevive?.expectedSessionFile;
		if (expectedFile !== undefined) this.#assertRestoreTarget(id, this.#registry.get(id), expectedFile);
		const park = this.#parks.get(id);
		if (park) {
			const parked = this.#registry.get(id);
			// Cancel if the live session is still attached — keep it instead of
			// thrashing dispose + revive.
			if (parked?.session && !park.detached && park.cancel()) {
				await park.promise;
				const kept = this.#registry.get(id);
				if (expectedFile !== undefined) this.#assertRestoreTarget(id, kept, expectedFile);
				if (kept?.session && !this.#releasing.has(parked)) {
					// Park cleared the idle timer; re-arm so TTL park still works.
					const adopted = this.#adopted.get(id);
					if (adopted && adopted.ref === parked && parked.status === "idle") this.#armTimer(id, adopted);
					return { session: kept.session, agentId: kept.id, revived: false };
				}
			} else {
				// Already committed to detach (or no live session): wait for park,
				// then fall through to the revive path.
				await park.promise;
			}
		}

		let ref = this.#registry.get(id);
		if (expectedFile !== undefined) this.#assertRestoreTarget(id, ref, expectedFile);
		if (!ref) {
			throw new Error(
				suppressedTranscriptNote(id) ??
					`Unknown agent "${id}" — it was never registered or has been released. If a transcript exists, read history://${id}.`,
			);
		}
		if (
			options?.instanceId !== undefined &&
			(ref.status === "aborted" || !ref.session) &&
			refInstanceId(ref) !== options.instanceId
		) {
			throw new Error(
				`"${id}" is no longer the agent session this request was addressed to; nothing was reopened or revived.`,
			);
		}
		// A release is disposing the agent's session: hand out nothing meanwhile. A kill keeps its row,
		// `aborted`, and the agent can be reopened once the kill ends; any other release unregisters it.
		if (this.#releasing.has(ref)) {
			throw new Error(
				ref.status === "aborted"
					? `Agent "${id}" is still shutting down after its kill; retry once it has stopped.`
					: `Agent "${id}" is being released and cannot be revived.`,
			);
		}
		if (ref.status === "aborted") ref = await this.#reopen(id, ref, coldRevive?.reviverFactory);
		// A revive attaches its session before it finishes initializing it: join the revive rather
		// than hand out a session whose extensions have not re-registered their tools yet. This
		// comes before the liveness probe below: a revive in flight has already claimed the
		// journal, so probing first would read this process's own revive as a live session
		// holding the transcript and refuse to join it.
		const inflight = this.#revivals.get(id);
		if (inflight?.ref === ref) return { session: await inflight.promise, agentId: ref.id, revived: true };
		if (ref.session) return { session: ref.session, agentId: ref.id, revived: false };
		// A ref whose journal a live agent loop writes is not revivable, however
		// it got here (a scan that ran before the session went live, a kill and
		// re-registration, a collab mirror): rebuilding it would run a second
		// agent loop on a running session.
		if (ref.sessionFile) {
			const holder = sessionJournalLiveness(ref.sessionFile);
			if (holder !== "free") return this.#liveJournalTarget(ref.id, ref.sessionFile, holder, options?.instanceId);
		}
		const revival = this.#resolveAndRevive(id, ref, coldRevive);
		const pending: RevivingAgent = { ref, promise: revival };
		this.#revivals.set(id, pending);
		try {
			return { session: await revival, agentId: ref.id, revived: true };
		} finally {
			if (this.#revivals.get(id) === pending) this.#revivals.delete(id);
		}
	}

	#assertRestoreTarget(id: string, ref: AgentRef | undefined, expectedFile: string): void {
		if (ref?.sessionFile !== expectedFile || ref.status === "aborted") {
			throw new Error(`Subagent "${id}" no longer names the journal selected by restore.`);
		}
	}

	/**
	 * Where a request for a ref whose journal a live session holds goes. When
	 * that session runs here, the name means it: hand the request to it, and
	 * repair the registry — drop the dead ref, bind the name to the live agent
	 * — so every later lookup agrees without re-deriving this. A journal held
	 * in another process, or a copy of a live journal (same session id,
	 * different file), has no local session to hand back; say what holds it
	 * instead of forking the agent.
	 */
	#liveJournalTarget(
		id: string,
		sessionFile: string,
		holder: LiveJournalHolder,
		expectedInstance?: string,
	): LiveAgentTarget {
		const live = bindRunningJournalName(this.#registry, id, sessionFile, holder);
		if (live?.session) {
			// The send was addressed to one session instance (its `toInstance`, captured where the send started).
			// The pane now running this journal is a different instance, so it is not the endpoint the send was
			// addressed to: refuse rather than redirect the body to whoever took the journal after the send. The
			// name is still repaired to the live agent above; only this one delivery is refused.
			if (expectedInstance !== undefined) {
				const liveInstance = live.session.instanceId ?? refInstanceId(live);
				if (liveInstance !== expectedInstance) {
					throw new Error(
						`"${id}" is no longer the agent session this request was addressed to; nothing was reopened or revived.`,
					);
				}
			}
			logger.debug("Resolved a live session's transcript to the agent running it", { id, agentId: live.id });
			return { session: live.session, agentId: live.id, revived: false };
		}
		throw new Error(liveJournalRefusal(id, sessionFile, holder));
	}

	/**
	 * Turn a killed ref into a fresh `parked` generation on the same transcript
	 * and drop its kill marker, so the cold-revive path can rebuild it. Probes the
	 * call-scoped reviver, else the persisted factory, first: a transcript nothing
	 * can revive stays killed. Concurrent calls for the same killed ref share one
	 * reopen.
	 */
	async #reopen(id: string, killed: AgentRef, reviverFactory?: PersistedSubagentReviverFactory): Promise<AgentRef> {
		const inflight = this.#reopens.get(id);
		if (inflight?.ref === killed) return inflight.promise;
		const pending: ReopeningAgent = { ref: killed, promise: this.#reopenKilled(id, killed, reviverFactory) };
		this.#reopens.set(id, pending);
		try {
			return await pending.promise;
		} finally {
			if (this.#reopens.get(id) === pending) this.#reopens.delete(id);
		}
	}

	async #reopenKilled(
		id: string,
		killed: AgentRef,
		reviverFactory?: PersistedSubagentReviverFactory,
	): Promise<AgentRef> {
		const sessionFile = killed.sessionFile;
		if (!sessionFile) throw new Error(`Agent "${id}" was killed and has no transcript to resume from.`);
		const factory = reviverFactory ?? this.#persistedReviverFactory;
		if (!factory) {
			throw new Error(
				`Agent "${id}" was killed and cannot be revived (no reviver registered). Read history://${id} for what it did.`,
			);
		}
		if (killed.session) {
			throw new Error(`Agent "${id}" is still shutting down after its kill; retry once it has stopped.`);
		}
		// Only decides whether the kill can be undone; the cold-revive path builds
		// its own reviver for the fresh generation.
		const reviver = await factory(killed);
		if (this.#disposed) {
			throw new Error(
				`Agent "${id}" revival aborted: its lifecycle was disposed while its transcript was being checked.`,
			);
		}
		if (!reviver) {
			throw new Error(
				`Agent "${id}" was killed and its transcript cannot be resumed (no session contract, isolated run, or its workspace is gone). Read history://${id} for what it did.`,
			);
		}
		// A release of the killed ref began while its transcript was checked: it stays ended.
		if (this.#releasing.has(killed))
			throw new Error(`Agent "${id}" was released while its transcript was being checked.`);
		const reopened = this.#registry.reopen(id, killed);
		if (!reopened) throw new Error(`Agent "${id}" changed while its transcript was being checked.`);
		await removeAgentTombstone(id, sessionFile);
		return reopened;
	}

	/**
	 * Resolve a reviver and bring the agent back to a live session. A ref
	 * restored from disk is `parked` with a sessionFile but no in-memory
	 * adoption; build a reviver via the injected persisted-subagent factory and
	 * adopt it so the agent rejoins the normal idle↔parked lifecycle. Throws
	 * when the agent is not revivable or no reviver can be produced.
	 */
	async #resolveAndRevive(id: string, ref: AgentRef, coldRevive?: ColdReviveOptions): Promise<AgentSessionHandle> {
		const current = this.#adopted.get(id);
		// A reviver-less adoption of this ref (its warm reviver's thread died) keeps
		// its release hook through cold revival and restores it if that fails.
		const prior = current?.ref === ref ? current : undefined;
		let adoption = prior?.reviver ? prior : undefined;
		const persistedFactory = coldRevive?.reviverFactory ?? this.#persistedReviverFactory;
		let coldReviver: AgentReviver | undefined;
		if (!adoption && ref.status === "parked" && ref.sessionFile && persistedFactory) {
			coldReviver = await persistedFactory(ref);
			// Teardown can complete during the factory await. A late cold revive must
			// not cold-adopt (and later attach a live session + TTL) into a disposed
			// manager — reject deterministically before creating any session.
			if (this.#disposed) {
				throw new Error(
					`Agent "${id}" revival aborted: its lifecycle was disposed while its persisted session was being prepared.`,
				);
			}
		}
		// Checked before a cold adoption: a release while the factory awaited (the end of the helper
		// session that spawned the agent) removed the ref or still waits on its session or release hook,
		// and an adoption for it would bring the agent back with nothing left to release it.
		if (this.#registry.get(id) !== ref) {
			throw new Error(`Agent "${id}" changed while its persisted session was being prepared.`);
		}
		if (coldRevive?.expectedSessionFile !== undefined) {
			this.#assertRestoreTarget(id, ref, coldRevive.expectedSessionFile);
		}
		if (this.#releasing.has(ref)) {
			throw new Error(`Agent "${id}" was released while its persisted session was being prepared.`);
		}
		if (coldReviver) {
			adoption = {
				ref,
				idleTtlMs: coldRevive?.reviverFactory
					? (coldRevive.idleTtlMs ?? 0)
					: (prior?.idleTtlMs ?? this.#persistedReviveTtlMs()),
				reviver: reviveWithClosure,
				reviveState: coldReviver,
				onRelease: prior?.onRelease,
				onPark: prior?.onPark,
			};
		}
		// Also checked before a cold adoption: a kill that completed while the factory awaited left the ref
		// `aborted` with its release hook run, and an adoption would keep that hook for a later release to run again.
		const reviver = adoption?.reviver;
		if (ref.status !== "parked" || !adoption || !reviver) {
			throw new Error(
				`Agent "${id}" is ${ref.status} and cannot be revived${reviver ? "" : " (no reviver registered)"}. Its transcript remains readable at history://${id}.`,
			);
		}
		if (coldReviver) this.#adopted.set(id, adoption);
		const reviveState = adoption.reviveState;
		try {
			return await this.#revive(id, ref, adoption, reviver, reviveState);
		} catch (error) {
			// A failed cold revive (stale ctx, missing cwd, bad MCP) must not leave a
			// poisoned reviver stuck in #adopted — drop it so a later ensureLive
			// rebuilds via the factory (which may have fresher context by then).
			if (coldReviver && this.#adopted.get(id) === adoption) {
				if (prior) this.#adopted.set(id, prior);
				else this.#adopted.delete(id);
			}
			// A warm reviver revives nothing when its transcript's newest revive inputs are not its last park's: there
			// are none (written before they were recorded), or they are an earlier park's (a write that failed) or
			// another subagent's (a seance fork's copy of its source's). Drop it as a dead worker's is dropped
			// ({@link forgetRevivers}), and revive cold from the transcript, through the caller's cold reviver when it
			// passed one (ACP installs no global factory).
			if (
				error instanceof WarmReviveInputsMissingError &&
				adoption === prior &&
				this.#adopted.get(id) === prior &&
				holdsReviver(prior, reviver, reviveState)
			) {
				forgetAdoptedReviver(prior);
				return this.#resolveAndRevive(id, ref, coldRevive);
			}
			throw error;
		}
	}

	/**
	 * Dispose if live and drop timers. When `expected` is given, only a ref
	 * matching it is released; a stale release can never take down a newer
	 * same-id ref. Returns true when a matching ref was released.
	 *
	 * By default the ref is unregistered (teardown / one-shot removal). Pass
	 * `tombstone: true` for an explicit kill: the ref is kept registered as a
	 * terminal `aborted` row (session detached) instead of being removed, so a
	 * later persisted-subagent scan (e.g. Agent Hub reopen) skips it via its
	 * `if (!registry.get(id))` guard rather than re-adopting the surviving
	 * on-disk transcript as a fresh `parked` row. Mirrors
	 * `finalizeSubagentLifecycle`'s explicit-kill path. The kill stops the agent
	 * and its own jobs, it does not destroy it: {@link ensureLive} (a message, Hub
	 * revive/focus) reopens the transcript.
	 */
	async release(id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions): Promise<boolean> {
		const adopted = this.#adopted.get(id);
		const current = this.#registry.get(id);
		const currentMatches =
			current && (expected === undefined || current === expected || current.session === expected);
		const adoptedMatches =
			adopted && (expected === undefined || adopted.ref === expected || adopted.ref.session === expected);
		const ref = currentMatches ? current : adoptedMatches ? adopted.ref : undefined;
		const onRelease = adopted && adopted.ref === ref ? adopted.onRelease : undefined;
		if (!ref) return false;
		this.#releasing.set(ref, (this.#releasing.get(ref) ?? 0) + 1);
		try {
			if (adopted?.ref === ref) {
				clearTimeout(adopted.timer);
				this.#adopted.delete(id);
				dropReviver(adopted);
			}

			const park = this.#parks.get(id);
			if (park && park.ref === ref) {
				// Prefer cancel when the session is still live so release owns dispose.
				if (!park.detached) park.cancel();
				await park.promise;
			}

			const live = this.#registry.get(id) === ref ? ref.session : null;
			if (options?.tombstone) {
				// Apply the terminal transition synchronously, before any await. The
				// dying session's own dispose path calls unregisterUnlessParked
				// (sdk.ts), which spares a ref only when it is already `aborted` AND
				// already detached; awaiting persistAgentTombstone before this
				// transition left a window in which that unregister deleted the ref
				// (issue #10531). Persisting the sidecar afterward is safe: within the
				// process the still-registered `aborted` row already blocks re-adoption
				// via the `if (!registry.get(id))` discovery guard, and the sidecar
				// only needs to exist before a later cross-restart discovery pass —
				// release awaits the write below before returning.
				// Detach before publishing `aborted`: setStatus emits synchronously, so
				// every subscriber must observe a terminal ref with session === null.
				if (!this.#registry.detachSession(id, ref) || !this.#registry.setStatus(id, "aborted", ref)) {
					logger.warn("AgentLifecycleManager.release: terminal transition rejected", { id });
				}
			}
			let unmarked: { sessionFile: string; storage: SessionStorage; error: unknown } | undefined;
			try {
				if (options?.tombstone && ref.sessionFile) {
					// The live session's storage, else the one the ref was registered or
					// scanned with; the process default only when neither is known.
					const storage =
						live?.sessionManager?.getStorage?.() ?? refSessionStorage(ref) ?? defaultSessionStorage();
					try {
						await persistAgentTombstone(ref.sessionFile, storage);
					} catch (error) {
						// A live session writes back a transcript that vanished at its next entry
						// (SessionManager#appendToCurrentSessionFile rewrites a file it cannot
						// account for), and its dispose below records entries. A missing
						// directory now is not yet a missing transcript: decide after the dispose.
						if (!live || !isEnoent(error)) throw error;
						unmarked = { sessionFile: ref.sessionFile, storage, error };
					}
				}
			} finally {
				// Detaching removes the registry's only route to the live session. Always
				// dispose the captured session, even when tombstone persistence fails.
				if (live) {
					try {
						await live.dispose(
							options?.tombstone ? { ownedJobsEnd: "stop", ...options.dispose } : options?.dispose,
							this.#teardown.signal,
						);
					} catch (error) {
						logger.warn("AgentLifecycleManager.release: session dispose failed", { id, error: String(error) });
					}
				}
				try {
					await onRelease?.(this.#teardown.signal);
				} catch (error) {
					logger.warn("AgentLifecycleManager.release: owned resource cleanup failed", {
						id,
						error: String(error),
					});
				}
			}
			if (unmarked) {
				// Still gone after the dispose: there is nothing to mark, and the kill fails
				// as file storage's does. Back again: mark the transcript the session wrote.
				if (!(await unmarked.storage.exists(unmarked.sessionFile))) throw unmarked.error;
				await persistAgentTombstone(unmarked.sessionFile, unmarked.storage);
			}
			if (!options?.tombstone) this.#registry.unregister(id, ref);
			return true;
		} finally {
			// A revive may start again once no release of this ref is left.
			const releases = (this.#releasing.get(ref) ?? 1) - 1;
			if (releases > 0) this.#releasing.set(ref, releases);
			else this.#releasing.delete(ref);
			// Waiters for the agent settle once no release of its id is left.
			if (!this.isReleasing(id)) {
				this.#releaseWaiters.get(id)?.resolve();
				this.#releaseWaiters.delete(id);
			}
		}
	}

	/**
	 * Tear everything down at the process exit; disposing the global manager makes its next owner a
	 * fresh instance. `ownedJobsEnd` says how each agent's turn and own jobs end, cut off by default as
	 * the process exit ends them. A session that ends while the process goes on releases only the
	 * agents under it ({@link releaseUnder}).
	 */
	async dispose(options: AgentLifecycleDisposeOptions = {}): Promise<void> {
		this.#unsubscribe?.();
		this.#disposed = true;
		this.#unsubscribe = undefined;
		await this.#releaseAll([...new Set([...this.#adopted.keys(), ...this.#parks.keys()])], options, true);
		this.#revivals.clear();
		this.#parks.clear();
		this.#parkHooksAwaitingDetach.clear();
		this.#persistedReviverFactory = undefined;
		this.#sessionReviverFactories.clear();
		if (AgentLifecycleManager.#global === this) AgentLifecycleManager.#global = undefined;
	}

	/**
	 * Release every registered agent whose ancestry ({@link agentHasAncestor}) reaches `ancestorId`,
	 * whatever its status, each as {@link dispose} releases it. A session that ends while the process
	 * goes on (a `/security` scan, an ACP session's close) ends the agents under it this way once its own
	 * turn and jobs have stopped. A subagent still running is released too: its session is disposed and
	 * its ref unregistered, and its run's finalize adopts nothing (an adoption while the release runs is
	 * refused and runs the release hook; after it, the ref is gone). A killed agent's `aborted` row is
	 * unregistered, so no message reopens it under the ended session; its tombstone on disk makes a later
	 * scan of that session's root register its transcript as `aborted`, not `parked`. An agent a revive or
	 * a reopen is bringing back is released through its registered ref, so the revive finds it gone and
	 * fails. Every other agent, this manager and its revivers go on.
	 */
	async releaseUnder(ancestorId: string, options: AgentLifecycleDisposeOptions = {}): Promise<void> {
		const under = this.#registry.list().filter(ref => agentHasAncestor(this.#registry, ref, ancestorId));
		await this.#releaseAll(
			under.map(ref => ref.id),
			options,
		);
	}

	/**
	 * Release each of `ids`, distinct, as `options` says, waiting for each until the deadline; a release
	 * past it goes on as late cleanup.
	 */
	async #releaseAll(
		ids: readonly string[],
		options: AgentLifecycleDisposeOptions,
		processExit = false,
	): Promise<void> {
		const deadlineAt = options.deadlineAt ?? Date.now() + AGENT_RELEASE_GRACE_MS;
		// The deadline must fire while a worker is held without keeping an otherwise drained process alive.
		const deadline = AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()));
		if (processExit) {
			// Scoped releases keep their own deadline. Concurrent process disposals drop shared holds at the latest one.
			this.#teardownAt = Math.max(this.#teardownAt, deadlineAt);
			deadline.addEventListener(
				"abort",
				() => {
					if (deadlineAt === this.#teardownAt) this.#teardown.abort();
				},
				{ once: true },
			);
		}
		const ownedJobsEnd = options.ownedJobsEnd ?? "shutdown";
		// At the process exit, the subagents of an agent's own jobs are parked, not stopped, so
		// `omp --restore` goes on with them. A turn still running (a revived or woken agent) is
		// cut off too: its session records a process exit, so `omp --restore` goes on with it. An
		// idle agent's `session_exit` record stays a plain dispose. A stop ends a running agent as
		// it ends an idle one: its turn and its own jobs stop, and no process exit is recorded.
		const idle: AgentReleaseOptions = { dispose: { ownedJobsEnd } };
		const running: AgentReleaseOptions =
			ownedJobsEnd === "stop" ? idle : { dispose: { reason: postmortem.Reason.EXIT, ownedJobsEnd } };
		await Promise.all(
			ids.map(async id => {
				const releaseOptions = this.#registry.get(id)?.status === "running" ? running : idle;
				const release = this.release(id, undefined, releaseOptions).then(() => {});
				try {
					await untilAborted(deadline, release);
				} catch (error) {
					if (Date.now() >= deadlineAt) {
						trackLateCleanup(release, { id, resource: "adopted-agent" });
					}
					logger.warn("Agent cleanup exceeded its deadline", {
						id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
		);
	}

	async #revive(
		id: string,
		ref: AgentRef,
		adopted: AdoptedAgent,
		reviver: HeldReviver,
		reviveState: unknown,
	): Promise<AgentSessionHandle> {
		const session = await reviver(ref, reviveState, this.#teardown.signal);
		if (this.#disposed || this.#releasing.has(ref)) {
			// The owning lifecycle tore down, or a release of this agent began, while the reviver was
			// in flight; dispose the freshly built session instead of attaching it, and fail the waiter.
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(
				this.#disposed
					? `Agent "${id}" revival aborted: its lifecycle was disposed while its persisted session was reviving.`
					: `Agent "${id}" revival aborted: it was released while its persisted session was reviving.`,
			);
		}
		let liveRef = this.#registry.get(id);
		if (liveRef === ref && ref.status === "parked" && !ref.session) {
			// A simple reviver returned a session without claiming the parked ref;
			// attach it here while the exact ref is still revivable.
			if (!this.#registry.attachSession(id, session, ref.sessionFile, ref)) {
				await session.dispose(undefined, this.#teardown.signal);
				throw new Error(`Agent "${id}" changed before its persisted session could attach.`);
			}
			liveRef = ref;
		} else if (
			liveRef !== ref ||
			liveRef.status !== "running" ||
			liveRef.session !== session ||
			liveRef.kind !== ref.kind ||
			liveRef.parentId !== ref.parentId ||
			liveRef.sessionFile !== ref.sessionFile
		) {
			// createAgentSession may have already claimed this exact parked ref and
			// attached the returned session. Any other state — especially an
			// `aborted` tombstone set while revive() was in flight — is stale.
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(`Agent "${id}" was replaced or became terminal while its persisted session was reviving.`);
		}
		adopted.ref = liveRef;
		// Emits status_changed → "idle", which re-arms the TTL timer below.
		if (!this.#registry.setStatus(id, "idle", liveRef)) {
			await session.dispose(undefined, this.#teardown.signal);
			throw new Error(`Agent "${id}" changed before its persisted session became idle.`);
		}
		return session;
	}

	#armTimer(id: string, adopted: AdoptedAgent): void {
		if (adopted.idleTtlMs <= 0) return;
		clearTimeout(adopted.timer);
		const timer = setTimeout(() => {
			adopted.timer = undefined;
			// A session still owing turns to IRC messages (held by a run publishing
			// its result, or queued) would drop them when parked. Try again once the
			// TTL passes anew.
			if (adopted.ref.session?.ircWakesPending) {
				this.#armTimer(id, adopted);
				return;
			}
			void this.park(id);
		}, adopted.idleTtlMs);
		timer.unref?.();
		adopted.timer = timer;
	}

	#onRegistryEvent(event: RegistryEvent): void {
		// A park begun for a dying thread fires its hook as the caller detaches the ref and parks it.
		if (this.#parkHooksAwaitingDetach.get(event.ref.id) === event.ref && isParkedAndDetached(event.ref)) {
			this.#fireParkAfterDetach(event.ref.id, event.ref);
		}
		const adopted = this.#adopted.get(event.ref.id);
		if (!adopted || adopted.ref !== event.ref) return;
		if (event.type === "removed") {
			clearTimeout(adopted.timer);
			this.#adopted.delete(event.ref.id);
			dropReviver(adopted);
			return;
		}
		if (event.type !== "status_changed") return;
		if (event.ref.status === "running") {
			if (adopted.timer) {
				clearTimeout(adopted.timer);
				adopted.timer = undefined;
			}
		} else if (event.ref.status === "idle") {
			// Don't re-arm while a park is in flight — the park owns the transition.
			if (this.#parks.has(event.ref.id)) return;
			this.#armTimer(event.ref.id, adopted);
		}
	}
}

/**
 * A fresh spawn's id is held by another agent generation, so the spawn may not take it. `reason` says why, in the
 * message; `options.cause` carries it (the error of the reviver factory that kept a parked agent, or the reason).
 */
export class AgentIdOwnedError extends Error {
	constructor(agentId: string, reason?: string, options?: ErrorOptions) {
		super(
			`Agent "${agentId}" is already owned by another session generation${reason ? `: ${reason}` : ""}.`,
			options,
		);
	}
}

/**
 * A spawn's refusal when the id it asked for is held by a parked agent whose reviver factories did not all answer
 * within {@link RECLAIM_FACTORY_ANSWER_BOUND_MS} whether it can come back: a silent factory may yet find it revivable,
 * so the parked agent keeps the id. `factories` names the silent ones.
 */
export class ReviverFactoryUnansweredError extends AgentIdOwnedError {
	readonly agentId: string;
	readonly factories: string[];
	readonly boundMs: number;

	constructor(agentId: string, factories: string[], boundMs: number) {
		const reason = silentFactoriesReason(factories, boundMs);
		super(agentId, reason, { cause: reason });
		this.name = "ReviverFactoryUnansweredError";
		this.agentId = agentId;
		this.factories = factories;
		this.boundMs = boundMs;
	}
}

/**
 * Whether a fresh spawn may register `id` in `registry`: no agent holds it, or the one that does is a parked corpse —
 * no live session, no reviver — that every reviver factory able to read its transcript found no way back for, which
 * this reclaims (#8490, {@link AgentLifecycleManager.reclaimDeadCorpse}). Reclaiming leaves the corpse's transcript
 * readable at `history://`. The isolation runner and the task executor ask while they hold the id's launch reservation
 * ({@link AgentRegistryApi.reserveLaunch}), before the workspace and the spawn's transcript open, so no second launch
 * of the id passes in between; `createAgentSession` asks again before it writes the transcript it was handed. A
 * refused spawn changes nothing another agent owns. {@link spawnIdRefusal} also says why a spawn is refused.
 */
export async function freeAgentIdForSpawn(registry: AgentRegistryApi, id: string): Promise<boolean> {
	return (await spawnIdRefusal(registry, id)) === undefined;
}

/**
 * The refusal a fresh spawn of `id` throws, or undefined when it may register the id ({@link freeAgentIdForSpawn}): a
 * {@link ReviverFactoryUnansweredError} when a reviver factory did not say in time whether the parked agent holding
 * the id can come back, else an {@link AgentIdOwnedError}. `options` carries the spawn's cancel and its wait notice
 * ({@link CorpseReclaimOptions}).
 */
export async function spawnIdRefusal(
	registry: AgentRegistryApi,
	id: string,
	options?: CorpseReclaimOptions,
): Promise<AgentIdOwnedError | undefined> {
	const current = registry.get(id);
	if (!current) return undefined;
	const lifecycle = AgentLifecycleManager.global();
	if (!lifecycle.manages(registry)) return new AgentIdOwnedError(id);
	const verdict = await lifecycle.reclaimDeadCorpseVerdict(id, current, options);
	if (verdict.reclaimed) return undefined;
	if (verdict.silentFactories?.length) {
		return new ReviverFactoryUnansweredError(id, verdict.silentFactories, RECLAIM_FACTORY_ANSWER_BOUND_MS);
	}
	if (verdict.reason === undefined) return new AgentIdOwnedError(id);
	return new AgentIdOwnedError(id, verdict.reason, { cause: verdict.cause ?? verdict.reason });
}
