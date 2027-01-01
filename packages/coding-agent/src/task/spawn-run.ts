/**
 * A subagent run that holds one spawn-semaphore permit until it settles.
 *
 * The task tool starts every spawn through a `SpawnRun`: during dispatch, or
 * speculatively while the call's `tasks[]` still streams (see
 * `./speculative-launch`). The run executes detached from any owner; the
 * owner that adopts it binds its abort signal and progress/artifact sinks via
 * {@link SpawnRun.attach}, and the latest progress update replays on attach so
 * a run that advanced before adoption is not rendered as pending.
 */
import type { AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { TaskToolDetails } from "./task-details";
import { runRetainedCleanup } from "../async/retained-artifacts";
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
import { observeOptionalStep, runOptionalStep, warnOptionalStep } from "./optional-step";
import { TOOLS_SOURCE_LABEL } from "./widget-inputs";

/** Wall-clock stamps a spawn reports to the executor: call time and permit time. */
export interface SpawnLaunchTiming {
	invokedAt: number;
	acquiredAt: number;
}

/** Permit source bounding concurrent subagents; the task tool's session semaphore. */
export interface SpawnPermit {
	acquire(signal: AbortSignal): Promise<void>;
	release(): void;
	/** Permits free now; without it a run is never known to wait for one. */
	available?(): number;
}

/** Everything the run body needs from its `SpawnRun`. */
export interface SpawnRunBody {
	signal: AbortSignal;
	timing: SpawnLaunchTiming;
	onUpdate: AgentToolUpdateCallback<TaskToolDetails>;
	onArtifactsRetained: (cleanup: () => Promise<void>) => void;
	/** The run's {@link SpawnRun.tools} tap. */
	tools: TextTap;
}

/** Launch-time identity an adopter checks: the pre-claimed agent id and whether the run is job-detached. */
export interface SpawnIdentity {
	agentId?: string;
	detached: boolean;
}

/** Owner bindings applied when a run is adopted. */
export interface SpawnRunOwner {
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<TaskToolDetails>;
	onArtifactsRetained?: (cleanup: () => Promise<void>) => void;
}

export class SpawnRun {
	readonly #controller = new AbortController();
	#onUpdate: AgentToolUpdateCallback<TaskToolDetails> | undefined;
	#lastUpdate: AgentToolResult<TaskToolDetails> | undefined;
	#onArtifactsRetained: ((cleanup: () => Promise<void>) => void) | undefined;
	#retainedCleanup: (() => Promise<void>) | undefined;
	#discarded = false;
	#bodyStarted = false;
	/** Set as the run settles, before `result` does: from then on the run delivers nothing and binds no owner sink. */
	#settled = false;
	#waitingForSlot: boolean;
	readonly #retire: (() => Promise<void>) | undefined;
	/**
	 * The subagent's finished tool calls with their results, as the `tools`
	 * source of its job widget; closed once the run settles.
	 */
	readonly tools = new TextTap(TOOLS_SOURCE_ID, TOOLS_SOURCE_LABEL);
	/** Resolves once the permit is held; rejects with the acquire error when aborted first. */
	readonly started: Promise<SpawnLaunchTiming>;
	/** The run's payload; rejects when `started` does, or with the body's own error. */
	readonly result: Promise<AgentToolResult<TaskToolDetails>>;

	/** Whether the run waits for a permit: none was free when it asked, and it neither got one nor stopped asking since. */
	get waitingForSlot(): boolean {
		return this.#waitingForSlot;
	}

	/**
	 * Acquire a permit, then run `body` and release the permit when it settles.
	 * `retire` kills the agent a discarded run registered, once that run settles.
	 */
	constructor(
		permit: SpawnPermit,
		body: (run: SpawnRunBody) => Promise<AgentToolResult<TaskToolDetails>>,
		readonly identity: SpawnIdentity,
		retire?: () => Promise<void>,
	) {
		this.#retire = retire;
		const invokedAt = Date.now();
		this.#waitingForSlot = (permit.available?.() ?? 1) <= 0;
		this.started = permit
			.acquire(this.#controller.signal)
			.finally(() => {
				this.#waitingForSlot = false;
			})
			.then(() => ({ invokedAt, acquiredAt: Date.now() }));
		this.result = this.started.then(
			async timing => {
				try {
					// A run discarded between its slot and its body does no work: the body would set up a subagent only to stop.
					if (this.#discarded) throw this.#controller.signal.reason;
					this.#bodyStarted = true;
					return await body({
						signal: this.#controller.signal,
						timing,
						onUpdate: update => {
							// A settled run keeps the last update it sent while it ran, and reaches no owner.
							if (this.#settled) return;
							this.#lastUpdate = update;
							const sent = this.#onUpdate?.(update);
							// The owner's sink is the owner's: a rejection it returns is logged, never left unhandled.
							observeOptionalStep("a run's progress report to its owner", sent, this.#context());
							return sent;
						},
						onArtifactsRetained: cleanup => {
							if (this.#onArtifactsRetained) this.#handOff(this.#onArtifactsRetained, cleanup);
							else if (this.#discarded || this.#settled) runRetainedCleanup(cleanup, this.#context());
							else this.#retainedCleanup = cleanup;
						},
						tools: this.tools,
					});
				} finally {
					this.#settle();
					// Releasing the slot is bookkeeping: it must not replace the run's result.
					runOptionalStep("a run's release of its subagent slot", () => permit.release(), this.#context());
				}
			},
			error => {
				this.#settle();
				throw error;
			},
		);
		// Close the tap once the run settles. The rejection handler also keeps an
		// unadopted run quiet: owners await `result` only after adoption, and a
		// discarded run is never awaited.
		const closeTools = () => this.tools.close();
		observeOptionalStep("closing a run's tool tap", this.result.then(closeTools, closeTools), this.#context());
	}

	/** Whether the run was stopped: its owner's signal aborted, or it was discarded. */
	get aborted(): boolean {
		return this.#controller.signal.aborted;
	}

	/** Whether the run entered its body: it held its permit and was not discarded first. */
	get bodyStarted(): boolean {
		return this.#bodyStarted;
	}

	/**
	 * Bind the adopting owner: its abort cancels the run, and buffered progress/artifacts flush to it.
	 * A run adopted after it settled binds no sink: it only hands over what it kept.
	 */
	attach(owner: SpawnRunOwner): void {
		// Cancellation binds first, so a replay that fails below still leaves the owner's abort on the run.
		const signal = owner.signal;
		if (signal?.aborted) this.#controller.abort(signal.reason);
		else if (signal) {
			const onAbort = () => this.#controller.abort(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			// The owner signal can outlive the run (a session- or job-scoped signal that never
			// aborts); drop the listener once the run settles so the signal does not pin it.
			const detach = () => signal.removeEventListener("abort", onAbort);
			observeOptionalStep("detaching a run from its owner's signal", this.result.then(detach, detach));
		}
		if (!this.#settled) {
			this.#onUpdate = owner.onUpdate;
			this.#onArtifactsRetained = owner.onArtifactsRetained;
		}
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) {
			if (owner.onArtifactsRetained) this.#handOff(owner.onArtifactsRetained, retained);
			else runRetainedCleanup(retained, this.#context());
		}
		// Last: an owner whose sink throws on the replay fails here, holding the run's abort and artifacts already.
		if (this.#lastUpdate) {
			observeOptionalStep("a run's replayed report", owner.onUpdate?.(this.#lastUpdate), this.#context());
		}
	}

	/**
	 * Give `cleanup` to the owner's artifact sink. A sink that throws took nothing: the cleanup runs now, so the
	 * directory neither leaks nor fails the run (live retention runs inside the run's own `finally`).
	 */
	#handOff(sink: (cleanup: () => Promise<void>) => void, cleanup: () => Promise<void>): void {
		try {
			sink(cleanup);
		} catch (error) {
			warnOptionalStep("a run's hand-off of its retained artifacts", error, this.#context());
			runRetainedCleanup(cleanup, this.#context());
		}
	}

	/** Log context naming the run. Never throws: a run whose identity cannot be read is still stopped and logged. */
	#context(): Record<string, unknown> {
		try {
			return { agentId: this.identity.agentId };
		} catch {
			return { agentId: "(unreadable)" };
		}
	}

	/**
	 * Mark the run settled and drop the owner's sinks. They close over the owner's job and that job's
	 * row, which can outlive the run, so a settled run holds neither; this runs before `result`
	 * settles, so no owner continuation sees a run that still delivers.
	 */
	#settle(): void {
		this.#settled = true;
		this.#onUpdate = undefined;
		this.#onArtifactsRetained = undefined;
	}

	/**
	 * Abort an unadopted run, drop anything it retained, and retire its agent
	 * once the run settles: nothing ever consumes its result, so the agent must
	 * not stay behind as a resumable (later `parked`) agent nobody reports on.
	 * Never throws, so a caller stopping several runs stops each of them.
	 */
	discard(reason: string): void {
		if (this.#discarded) return;
		this.#discarded = true;
		// The abort comes first and reads nothing of the run: a getter that throws cannot keep the run going.
		let failure: { error: unknown } | undefined;
		try {
			this.#controller.abort(new Error(reason));
		} catch (error) {
			failure = { error };
		}
		if (failure) warnOptionalStep("stopping a discarded run", failure.error, this.#context());
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) runRetainedCleanup(retained, this.#context());
		const retire = this.#retire;
		if (retire) {
			observeOptionalStep("retiring a discarded run's agent", this.result.then(retire, retire), this.#context());
		}
	}
}
