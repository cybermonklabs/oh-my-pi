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
import { TextTap } from "../job-widgets/text-tap";
import { TOOLS_SOURCE_ID } from "../job-widgets/types";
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
	/** The run's payload; rejects only when `started` does. */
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
					return await body({
						signal: this.#controller.signal,
						timing,
						onUpdate: update => {
							// A settled run keeps the last update it sent while it ran, and reaches no owner.
							if (this.#settled) return;
							this.#lastUpdate = update;
							return this.#onUpdate?.(update);
						},
						onArtifactsRetained: cleanup => {
							if (this.#onArtifactsRetained) this.#onArtifactsRetained(cleanup);
							else if (this.#discarded || this.#settled) void cleanup();
							else this.#retainedCleanup = cleanup;
						},
						tools: this.tools,
					});
				} finally {
					this.#settle();
					permit.release();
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
		void this.result.then(closeTools, closeTools);
	}

	/**
	 * Bind the adopting owner: its abort cancels the run, and buffered progress/artifacts flush to it.
	 * A run adopted after it settled binds no sink: it only hands over what it kept.
	 */
	attach(owner: SpawnRunOwner): void {
		const signal = owner.signal;
		if (signal?.aborted) this.#controller.abort(signal.reason);
		else if (signal) {
			const onAbort = () => this.#controller.abort(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			// The owner signal can outlive the run (a session- or job-scoped signal that never
			// aborts); drop the listener once the run settles so the signal does not pin it.
			const detach = () => signal.removeEventListener("abort", onAbort);
			void this.result.then(detach, detach);
		}
		if (!this.#settled) {
			this.#onUpdate = owner.onUpdate;
			this.#onArtifactsRetained = owner.onArtifactsRetained;
		}
		if (this.#lastUpdate) void owner.onUpdate?.(this.#lastUpdate);
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) {
			if (owner.onArtifactsRetained) owner.onArtifactsRetained(retained);
			else void retained();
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
	 */
	discard(reason: string): void {
		if (this.#discarded) return;
		this.#discarded = true;
		this.#controller.abort(new Error(reason));
		const retained = this.#retainedCleanup;
		this.#retainedCleanup = undefined;
		if (retained) void retained();
		const retire = this.#retire;
		if (retire) void this.result.then(retire, retire);
	}
}
