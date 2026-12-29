import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import { ASYNC_RESULT_MESSAGE_TYPE } from "./async-job-delivery";
import { LAUNCH_COMPLETION_MESSAGE_TYPE } from "./launch-completion";

/**
 * Who owns a turn the session starts, told to the turn observer
 * (`AgentSession.setIrcWakeTurnObserver`) as the turn opens.
 */
export interface TurnOwnership {
	/**
	 * The run that owns this turn, and every continuation of it the session runs. A monitor
	 * records an answer, a yield or a terminal reason only while `AgentSession.liveTurnOwner`
	 * still returns the token it was given.
	 */
	readonly owner: object;
	/**
	 * Whether the turn continues work that was already under way: a background job's result, a
	 * launch completion, an automatic retry. Its answer belongs to the run that owns that work,
	 * so an observer must not report it as its own.
	 */
	readonly continues: boolean;
}

/**
 * Whether a record asks the agent for something new, rather than delivering the outcome of work
 * the session already holds. A delivery continues the turn of whoever owns that work; everything
 * else — a prompt, an IRC message, a developer note — can start a turn of its own.
 */
function startsItsOwnTurn(record: AgentMessage): boolean {
	if (record.role !== "custom") return true;
	return record.customType !== ASYNC_RESULT_MESSAGE_TYPE && record.customType !== LAUNCH_COMPLETION_MESSAGE_TYPE;
}

/** The ids of the background jobs whose results `records` deliver. */
function deliveredJobIds(records: readonly AgentMessage[]): string[] {
	const ids: string[] = [];
	for (const record of records) {
		if (record.role !== "custom" || record.customType !== ASYNC_RESULT_MESSAGE_TYPE) continue;
		const jobs: unknown = isRecord(record.details) ? record.details.jobs : undefined;
		if (!Array.isArray(jobs)) continue;
		for (const job of jobs) if (isRecord(job) && typeof job.jobId === "string") ids.push(job.jobId);
	}
	return ids;
}

/**
 * Which run owns the turn a session is running.
 *
 * One session can carry turns of several runs: the task executor's drive, an IRC wake, an
 * operator's focused prompt. Only the owner may report a turn's answer, its yield or its terminal
 * reason, so the two failures this prevents are a run that reports another run's answer as its
 * own, and a run whose own failure another run swallowed, which reaches its parent as a subagent
 * that ended with no final message.
 *
 * The rule has one shape, and the session is the only place that knows every part of it:
 *
 * - A run that asked for the turn owns it, and says so with its own token.
 * - A turn the session starts itself with no new records — an automatic retry, a reminder, a rescue
 *   of a stalled stream, a drain of input queued behind the turn — continues the turn before it, so
 *   it stays with that turn's owner.
 * - A turn that only delivers finished work continues the run that started that work: the answer
 *   and the failure of that work are theirs. Where the session did not see the work start, it
 *   continues whoever holds the continuations.
 * - New input can start a turn of its own, but an owner is minted for it only once an observer
 *   takes it ({@link observe}). A turn nobody else reports on stays with the run already reading
 *   the session.
 */
export class SessionTurnOwner {
	#owner: object | undefined;
	#continuationHolder: object | undefined;
	#holderAwaitsTurn: (() => boolean) | undefined;
	/** The owner of the turn in flight when each background job registered, by job id. */
	readonly #jobStarters = new Map<string, object>();

	/**
	 * The one ownership check: whether the run `token` names owns `owner` — the turn in flight, by
	 * default, or the turn that started a job. An owner nobody named is everybody's, which is what an
	 * interactive session is. Every place that takes, reads or hands over a turn for a run asks this:
	 * a monitor that records an answer, a yield or a salvage; a run that claims the session; a
	 * delivery turn choosing whose work it continues.
	 */
	owns(token: object, owner: object | undefined = this.#owner): boolean {
		return owner === undefined || owner === token;
	}

	/**
	 * Records that background job `jobId` was started by the owner of the turn in flight, so the
	 * turn that later delivers its result continues that run's work and no other. The record lasts
	 * until that delivery turn binds, or the job id registers again: a delivery can outlive the
	 * manager's job row (it keeps retrying past retention), so the record is not tied to the row.
	 */
	noteJobStarted(jobId: string): void {
		if (this.#owner === undefined) this.#jobStarters.delete(jobId);
		else this.#jobStarters.set(jobId, this.#owner);
	}

	/**
	 * @param finishingTurn Whether the session is about to continue the current owner's turn
	 *   itself: an automatic retry is scheduled, or a tool-time stop rule is resuming it.
	 */
	constructor(private readonly finishingTurn: () => boolean) {}

	/** The run that owns the turn in flight, or the last one to run; `undefined` until one claims. */
	live(): object | undefined {
		return this.#owner;
	}

	/**
	 * Registers `token` as the owner of every turn the session starts to continue work it already
	 * holds. `awaitingTurn` tells whether that run is still waiting on a turn it asked for and
	 * that has not ended: input arriving then joins that turn rather than starting one of its
	 * own. Returns the release, which only drops a hold this token still has.
	 */
	holdContinuations(token: object, awaitingTurn?: () => boolean): () => void {
		this.#continuationHolder = token;
		this.#holderAwaitsTurn = awaitingTurn;
		return () => {
			if (this.#continuationHolder !== token) return;
			this.#continuationHolder = undefined;
			this.#holderAwaitsTurn = undefined;
		};
	}

	/** Binds the owner of a turn the session is starting, and returns what it bound. */
	bind(records: readonly AgentMessage[], token?: object): object {
		if (token !== undefined) this.#owner = token;
		else if (records.length === 0 || records.some(record => startsItsOwnTurn(record))) this.#owner ??= {};
		else this.#owner = this.#deliveryOwner(records);
		return this.#owner;
	}

	/**
	 * The owner of a turn that only delivers finished work. By default it continues the turn it
	 * joins ({@link #keepsTurn}) or else the run holding the continuations. Work another run
	 * started is that run's, so a turn that delivers only such work goes to the run that started
	 * it. A batch that also delivers the default owner's own work, or work the session did not see
	 * start, stays with the default owner, which may be waiting on it.
	 */
	#deliveryOwner(records: readonly AgentMessage[]): object {
		const fallback = this.#keepsTurn() ? this.#owner : (this.#continuationHolder ?? this.#owner);
		let foreign: object | undefined;
		let fallbackWork = false;
		for (const jobId of deliveredJobIds(records)) {
			const starter = this.#jobStarters.get(jobId);
			this.#jobStarters.delete(jobId);
			if (starter === undefined || fallback === undefined || this.owns(fallback, starter)) fallbackWork = true;
			else foreign ??= starter;
		}
		if (fallbackWork || foreign === undefined) return fallback ?? {};
		return foreign;
	}

	/**
	 * Whether the turn the session is starting stays with the run that owns the current one: the
	 * session is taking that turn up again itself, or the run is still waiting on a turn it asked
	 * for and input has arrived while it runs.
	 */
	#keepsTurn(): boolean {
		if (this.finishingTurn()) return true;
		return (
			this.#owner !== undefined && this.#owner === this.#continuationHolder && this.#holderAwaitsTurn?.() === true
		);
	}

	/**
	 * Binds the owner of a turn an observer is about to take, and returns it with `continues` and
	 * the `revert` to call when no observer takes the turn after all. New input gets an owner of
	 * its own here, and only here.
	 */
	observe(records: readonly AgentMessage[]): TurnOwnership & { revert: () => void } {
		const continues = !records.some(record => startsItsOwnTurn(record)) || this.#keepsTurn();
		const kept = this.bind(records);
		const owner = continues ? kept : {};
		this.#owner = owner;
		return {
			owner,
			continues,
			revert: () => {
				if (this.#owner === owner) this.#owner = kept;
			},
		};
	}
}
