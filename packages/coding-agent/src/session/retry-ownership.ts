/**
 * Who answers for the open retry attempt, and the one transition every exit reports to ({@link RetryOwnership.step}):
 * every reply and every exit of a run, a retry policy, a scheduled continuation, a run's end routine or its resume,
 * a disposal, a reset, a cancellation, an external reply and a send the transport accepted.
 *
 * Each attempt has a unique id (never reset, unlike the retry budget's count) and exactly one owner: the retry policy
 * that began it, then the continuation it scheduled, then the run that claims the agent for it (a coalesced claim
 * too), then that run's end routine, which begins the next attempt (the old id is then advanced), settles it, parks
 * its decision, or leaves it to the follow-up work it registered. A continuation scheduled within that end's scope (an
 * empty-stop, malformed-call, stream-stall, unexpected-stop, compaction, shake, promotion or length-stop retry, every
 * one) or held for it (a TTSR interruption's child) carries on its attempt as a retry's continuation does: the run
 * that claims the agent for it takes the attempt with no evidence (`continuation-sources.ts`).
 * A newer run with evidence that its request was accepted or answered takes the attempt from any owner but a
 * disposal. A decision a newer live run without such evidence follows is parked on that run: the end routine
 * finishes, and the run's evidence supersedes the park while its end without a send makes it ready to resume once the
 * parked routine has finished too. Only the owner settles the attempt; every owner's exit settles it or hands it on;
 * no exit waits on another run.
 *
 * Every step is synchronous and returns everything it decided at once ({@link RetryStepResult}): its answer, the
 * settlement of the attempt it closed, and the resumes it made ready. The caller takes the settled saga in the same
 * synchronous block, then writes the end (`auto_retry_end`, the release of the retry promise), then starts the
 * resumes, so a later event finds the attempt closed and no resume runs before the end it follows is taken.
 */

/** Who answers for the open attempt. */
export type RetryOwner =
	/** The retry policy invocation that began the attempt, until it schedules the attempt's continuation. */
	| { readonly kind: "policy"; readonly attempt: number }
	/** The attempt's scheduled continuation, until a run claims the agent for it. */
	| { readonly kind: "continuation"; readonly attempt: number }
	/**
	 * A live run: claimed by continuation `via`, claimed by a continuation scheduled within the scope of the end that held
	 * the attempt or held for that end (`successor-claimed`, no `via`), or a newer run with evidence (no `via`).
	 */
	| { readonly kind: "run"; readonly run: number; readonly via?: number }
	/** An end routine, or the resume of a parked one: `sent` says whether its run had evidence. */
	| { readonly kind: "end"; readonly run: number | undefined; readonly token: number; readonly sent: boolean }
	/** The attempt's decision is park `park`, on live run `on`. */
	| { readonly kind: "parked"; readonly park: number; readonly on: number }
	/**
	 * End `token` decided nothing and registered follow-up work: that work's end, the run a continuation it scheduled to
	 * carry on its turn claims the agent with, or a newer run's evidence decides.
	 */
	| { readonly kind: "handoff"; readonly token: number }
	/** The session is being disposed: its cancellation settles the attempt with the stop or cut-off it chooses. */
	| { readonly kind: "disposing" };

/** Who asks to settle, release, decide or begin. `session`: the session's own authority (a direct caller). */
export type RetryActor =
	| { readonly kind: "policy"; readonly attempt: number }
	| { readonly kind: "continuation"; readonly attempt: number }
	| { readonly kind: "run"; readonly run: number }
	| { readonly kind: "end"; readonly token: number }
	| { readonly kind: "session" };

/**
 * How a failure's decision went: decide now, parked, superseded by newer evidence, not this decider's (an attempt it
 * does not own, or an end whose routine is over), or cancelled (a cancelled end, or a session being disposed).
 */
export type RetryDecision = "eligible" | "deferred" | "superseded" | "not-owner" | "cancelled";

/** Why a step closed the attempt. `owner`: the owner asked. The others are exits of an owner or a cancellation. */
export type RetrySettleWhy =
	| "owner"
	| "recovered"
	| "cancelled"
	| "superseded"
	| "policy-ended"
	| "continuation-ended"
	| "run-ended"
	| "run-retired"
	| "end-failed"
	| "end-undecided"
	| "handoff-dropped";

export type RetryEvent =
	| { readonly type: "run-started"; readonly run: number }
	| { readonly type: "run-sent"; readonly run: number }
	| { readonly type: "run-retired"; readonly run: number }
	| { readonly type: "run-ended"; readonly run: number }
	| { readonly type: "reply"; readonly run: number | undefined; readonly external: boolean; readonly output: boolean }
	| { readonly type: "end-begin"; readonly run: number | undefined }
	| { readonly type: "end-done"; readonly token: number; readonly failed: boolean }
	/** Follow-up work end `token` scheduled (or work it scheduled scheduled): answered with the work's receipt. */
	| { readonly type: "successor"; readonly token: number }
	/** The follow-up work with this receipt ended; each receipt counts once. */
	| { readonly type: "successor-done"; readonly receipt: number }
	/**
	 * A continuation scheduled within the scope of end `token` (or held for it, a TTSR interruption's child) claimed the
	 * agent with run `run`: that run takes the attempt the end, or the handoff it left, still holds.
	 */
	| { readonly type: "successor-claimed"; readonly token: number; readonly run: number }
	| {
			readonly type: "decide";
			readonly actor: RetryActor;
			readonly failureOrdinal: number;
			readonly mayDefer: boolean;
			readonly terminal?: boolean;
	  }
	| { readonly type: "begin"; readonly actor: RetryActor; readonly failureOrdinal: number }
	| { readonly type: "announced"; readonly attempt: number }
	| { readonly type: "policy-done"; readonly attempt: number }
	| { readonly type: "scheduled"; readonly attempt: number }
	| { readonly type: "claimed"; readonly attempt: number; readonly run: number }
	| { readonly type: "continuation-done"; readonly attempt: number }
	| { readonly type: "settle"; readonly actor: RetryActor }
	| { readonly type: "release"; readonly actor: RetryActor }
	| { readonly type: "dispose-begin" }
	| { readonly type: "cancel"; readonly stopped: boolean; readonly final: boolean };

/** A park whose resume became ready: run its routine from its cursor under `token`, then report `end-done(token)`. */
export interface RetryResume {
	readonly park: number;
	readonly token: number;
}

/** A step's own answer to its event. */
export type RetryAnswer =
	| { readonly kind: "ignored" }
	| { readonly kind: "ok" }
	| { readonly kind: "token"; readonly token: number }
	| { readonly kind: "receipt"; readonly receipt: number }
	| { readonly kind: "decision"; readonly decision: RetryDecision; readonly park?: number }
	| { readonly kind: "began"; readonly attempt: number; readonly advanced: number | undefined };

/** The attempt a step closed. */
export interface RetrySettlement {
	readonly attempt: number;
	readonly why: RetrySettleWhy;
	/** The owner the attempt had when it closed. */
	readonly owner: RetryOwner;
	/** Whether the owning run (or run end) had evidence. */
	readonly sent: boolean;
	/** Whether any attempt of its sequence announced a start: it then owes one terminal `auto_retry_end`. */
	readonly announced: boolean;
	/** For a cancellation: whether it stops the turn (a stop record) or cuts it off. */
	readonly stopped?: boolean;
}

/** Everything one step decided. Take `settled` first, then act on `answer`, then start `resumes` in order. */
export interface RetryStepResult {
	readonly answer: RetryAnswer;
	readonly settled?: RetrySettlement;
	/** Resumes made ready, oldest failure first. */
	readonly resumes: readonly RetryResume[];
}

/** The open attempt: its id, its owner, the failure it retries, and the newest run that has held it. */
export interface OpenRetryAttempt {
	readonly id: number;
	readonly owner: RetryOwner;
	readonly failureOrdinal: number;
	readonly newestHolder: number;
	readonly sequenceAnnounced: boolean;
	/** A cancellation found a live run owning it: that run's next exit settles it cancelled with this intent. */
	readonly pendingCancel?: { readonly stopped: boolean };
}

interface Park {
	readonly id: number;
	readonly failureOrdinal: number;
	readonly on: number;
	/** The end token whose routine parked it. */
	readonly byToken: number;
	/** The failure run of that routine (the resume's run). */
	readonly run: number | undefined;
	/** Whether that routine has finished (reported `end-done`). */
	endDone: boolean;
	/** Set when the parked-on run ended without sending or was retired. */
	woken: boolean;
}

type RunState = { sent: boolean; retired: boolean };
type EndState = { run: number | undefined; sent: boolean; cancelled: boolean };

/** How many cancelled runs to remember for an end that arrives after the run's exit (disconnect-first paths). */
const CANCELLED_RUN_MEMORY = 32;

/**
 * Test seam: ownership violations go here as well as to the log (the test files collect them and assert none), and
 * every step goes to `onStep` with its answer (a census of the steps a session takes).
 */
export const retryOwnershipChecks: {
	onViolation?: (violation: string) => void;
	onStep?: (event: RetryEvent, answer: RetryAnswer) => void;
} = {};

const IGNORED: RetryAnswer = { kind: "ignored" };
const OK: RetryAnswer = { kind: "ok" };

export class RetryOwnership {
	readonly #onViolation: (violation: string) => void;
	#open: OpenRetryAttempt | undefined;
	readonly #parks = new Map<number, Park>();
	#nextAttempt = 0;
	#nextToken = 0;
	#nextPark = 0;
	#nextReceipt = 0;
	#disposing = false;
	readonly #runs = new Map<number, RunState>();
	#newestEvidence = 0;
	readonly #policies = new Set<number>();
	readonly #continuations = new Set<number>();
	readonly #ends = new Map<number, EndState>();
	/** Pending follow-up work: receipt → the end token it carries on. */
	readonly #receipts = new Map<number, number>();
	/** Runs whose attempt a cancellation settled at their exit: their end routines decide nothing. */
	readonly #cancelledRuns = new Set<number>();
	/** Pending follow-up work a cancellation cancelled: it starts nothing. */
	readonly #cancelledReceipts = new Set<number>();
	/** What the step in progress settled, and the resumes it made ready. */
	#settled: RetrySettlement | undefined;
	#ready: RetryResume[] = [];

	constructor(onViolation: (violation: string) => void) {
		this.#onViolation = onViolation;
	}

	get open(): OpenRetryAttempt | undefined {
		return this.#open;
	}

	/** How many parks are outstanding. */
	get parked(): number {
		return this.#parks.size;
	}

	/** How many end routines and resumes are live (have not reported `end-done`). */
	get liveEnds(): number {
		return this.#ends.size;
	}

	/** How many follow-up works are pending. */
	get pendingSuccessors(): number {
		return this.#receipts.size;
	}

	/** Whether the follow-up work with this receipt was cancelled with the retry it carries on: it starts nothing. */
	isReceiptCancelled(receipt: number): boolean {
		return this.#cancelledReceipts.has(receipt);
	}

	/** Whether `actor` owns the open attempt (the session always does). False with no attempt open. */
	owns(actor: RetryActor): boolean {
		const owner = this.#open?.owner;
		if (!owner || !this.#endActive(actor)) return false;
		return matches(owner, actor);
	}

	/** Whether end `token` was cancelled: what it decides from now on decides nothing. */
	isCancelled(token: number): boolean {
		return this.#ends.get(token)?.cancelled === true;
	}

	/** The one transition. Synchronous; it ends with the ownership check ({@link check}). */
	step(event: RetryEvent): RetryStepResult {
		this.#settled = undefined;
		this.#ready = [];
		const answer = this.#apply(event);
		this.#releaseReady();
		const violation = this.check();
		if (violation) this.#onViolation(`${violation} (after ${event.type})`);
		retryOwnershipChecks.onStep?.(event, answer);
		const result: RetryStepResult = {
			answer,
			...(this.#settled ? { settled: this.#settled } : {}),
			resumes: this.#ready,
		};
		this.#settled = undefined;
		this.#ready = [];
		return result;
	}

	#apply(event: RetryEvent): RetryAnswer {
		const open = this.#open;
		switch (event.type) {
			case "run-started": {
				this.#runs.set(event.run, { sent: false, retired: false });
				return OK;
			}
			case "run-sent": {
				const state = this.#runs.get(event.run);
				if (!state || state.sent || state.retired) return IGNORED;
				state.sent = true;
				this.#newestEvidence = Math.max(this.#newestEvidence, event.run);
				if (
					open &&
					!this.#disposing &&
					!open.pendingCancel &&
					event.run > open.newestHolder &&
					event.run > open.failureOrdinal
				) {
					this.#own({ kind: "run", run: event.run }, event.run);
				}
				for (const park of this.#parks.values()) {
					if (event.run > park.failureOrdinal) this.#dropPark(park, "superseded");
				}
				return OK;
			}
			case "run-retired": {
				const state = this.#runs.get(event.run);
				if (!state || state.retired) return IGNORED;
				state.retired = true;
				// The reset abandoned this run, so the end routine it is already in decides nothing and opens no
				// retry either: without this it closed the attempt the reset settled and began another one of its
				// own (OpenAI-family review of 9bf9797e, P1).
				for (const end of this.#ends.values()) if (end.run === event.run) end.cancelled = true;
				this.#wakeParksOn(event.run);
				const owner = this.#open?.owner;
				if ((owner?.kind === "run" || owner?.kind === "end") && owner.run === event.run) {
					if (this.#disposing) this.#own({ kind: "disposing" });
					else if (!this.#closePendingCancel()) this.#close("run-retired", state.sent);
				}
				return OK;
			}
			case "run-ended": {
				const state = this.#runs.get(event.run);
				if (!state) return IGNORED;
				this.#runs.delete(event.run);
				if (!state.sent) this.#wakeParksOn(event.run);
				const owner = this.#open?.owner;
				if (owner?.kind !== "run" || owner.run !== event.run) return OK;
				if (this.#closePendingCancel()) return OK;
				if (this.#disposing) this.#own({ kind: "disposing" });
				else if (owner.via !== undefined && this.#continuations.has(owner.via)) {
					this.#own({ kind: "continuation", attempt: owner.via });
				} else this.#close("run-ended", state.sent);
				return OK;
			}
			case "reply": {
				if (!open || event.external || event.run === undefined) return IGNORED;
				if (open.owner.kind !== "run" || open.owner.run !== event.run) return IGNORED;
				// A cancellation left to this run settles at its reply, whatever the reply says.
				if (this.#closePendingCancel()) return OK;
				if (!event.output) return IGNORED;
				this.#close("recovered", true);
				return OK;
			}
			case "end-begin": {
				const token = ++this.#nextToken;
				const state = event.run === undefined ? undefined : this.#runs.get(event.run);
				const sent = state?.sent === true;
				// A run a reset retired keeps its end routine, but that routine decides nothing and opens no retry: the
				// reset abandoned the run, so its end has no more authority than a cancelled run's (OpenAI-family
				// review of 9bf9797e, P1 — without this the retired run's end started a fresh attempt and sent the
				// replacement context installed after the reset).
				const cancelledRun =
					event.run !== undefined && (this.#cancelledRuns.delete(event.run) || state?.retired === true);
				const end: EndState = { run: event.run, sent, cancelled: cancelledRun };
				this.#ends.set(token, end);
				if (open?.owner.kind === "run" && open.owner.run === event.run) {
					if (this.#closePendingCancel()) {
						// The run's own end decides nothing: its cancellation settled the attempt.
						end.cancelled = true;
						this.#cancelledRuns.delete(open.owner.run);
					} else {
						this.#own({ kind: "end", run: event.run, token, sent }, event.run);
					}
				}
				return { kind: "token", token };
			}
			case "end-done": {
				const end = this.#ends.get(event.token);
				if (!end) return IGNORED;
				this.#ends.delete(event.token);
				for (const park of this.#parks.values()) if (park.byToken === event.token) park.endDone = true;
				const owner = this.#open?.owner;
				if (owner?.kind !== "end" || owner.token !== event.token) return OK;
				if (this.#disposing) this.#own({ kind: "disposing" });
				else if (this.#successorsOf(event.token) > 0) this.#own({ kind: "handoff", token: event.token });
				else this.#close(event.failed ? "end-failed" : "end-undecided", end.sent);
				return OK;
			}
			case "successor": {
				if (!this.#ends.has(event.token) && this.#successorsOf(event.token) === 0) return IGNORED;
				const receipt = ++this.#nextReceipt;
				this.#receipts.set(receipt, event.token);
				return { kind: "receipt", receipt };
			}
			case "successor-done": {
				const token = this.#receipts.get(event.receipt);
				if (token === undefined) return IGNORED;
				this.#receipts.delete(event.receipt);
				this.#cancelledReceipts.delete(event.receipt);
				const owner = this.#open?.owner;
				if (owner?.kind === "handoff" && owner.token === token && this.#successorsOf(token) === 0) {
					this.#close("handoff-dropped", false);
				}
				return OK;
			}
			case "successor-claimed": {
				// A continuation scheduled within an end's scope, or held for that end (a TTSR interruption's child),
				// carries on the attempt of that end, as a retry's continuation does (`claimed`): the run it claims the
				// agent with takes the attempt whether or not that run's request reports that it left, and that run's
				// end decides the next step (another reminder, a cap, or the next attempt on the same budget). A stream
				// function that reads no dispatch hold (an extension's own SDK, a native bridge) reports nothing for its
				// request. Without this step its run never took the attempt: the handoff closed it when the retry's work
				// ended, while the retry went on, so a cap published a second end and the next provider failure began
				// with a full budget.
				if (!open) return IGNORED;
				const owner = open.owner;
				if ((owner.kind !== "end" && owner.kind !== "handoff") || owner.token !== event.token) return IGNORED;
				// Only a run newer than every run that held the attempt: never the run whose end left it.
				if (event.run <= open.newestHolder) return IGNORED;
				const state = this.#runs.get(event.run);
				if (!state || state.retired) return IGNORED;
				this.#own({ kind: "run", run: event.run }, event.run);
				return OK;
			}
			case "decide": {
				// A cancelled end, or a session being disposed, decides nothing.
				if (this.#disposing || (event.actor.kind === "end" && this.#ends.get(event.actor.token)?.cancelled)) {
					return { kind: "decision", decision: "cancelled" };
				}
				// An end whose routine is over has no authority left.
				if (!this.#endActive(event.actor)) return { kind: "decision", decision: "not-owner" };
				if (event.terminal) {
					return {
						kind: "decision",
						decision: this.#newestEvidence > event.failureOrdinal ? "superseded" : "eligible",
					};
				}
				if (open && !this.owns(event.actor)) return { kind: "decision", decision: "not-owner" };
				if (this.#newestEvidence > event.failureOrdinal) return { kind: "decision", decision: "superseded" };
				const on =
					event.mayDefer && event.actor.kind === "end"
						? this.#newestUnsentRunAfter(event.failureOrdinal)
						: undefined;
				if (on === undefined || event.actor.kind !== "end") return { kind: "decision", decision: "eligible" };
				const park: Park = {
					id: ++this.#nextPark,
					failureOrdinal: event.failureOrdinal,
					on,
					byToken: event.actor.token,
					run: this.#ends.get(event.actor.token)?.run,
					endDone: false,
					woken: false,
				};
				this.#parks.set(park.id, park);
				if (open) this.#own({ kind: "parked", park: park.id, on });
				return { kind: "decision", decision: "deferred", park: park.id };
			}
			case "begin": {
				if (this.#disposing || !this.#endActive(event.actor)) return IGNORED;
				if (open && !this.owns(event.actor)) return IGNORED;
				const attempt = ++this.#nextAttempt;
				this.#open = {
					id: attempt,
					owner: { kind: "policy", attempt },
					failureOrdinal: event.failureOrdinal,
					newestHolder: Math.max(open?.newestHolder ?? 0, event.failureOrdinal),
					sequenceAnnounced: open?.sequenceAnnounced ?? false,
				};
				this.#policies.add(attempt);
				return { kind: "began", attempt, advanced: open?.id };
			}
			case "announced": {
				if (open?.id !== event.attempt) return IGNORED;
				this.#open = { ...open, sequenceAnnounced: true };
				return OK;
			}
			case "policy-done": {
				if (!this.#policies.delete(event.attempt)) return IGNORED;
				if (open?.owner.kind !== "policy" || open.owner.attempt !== event.attempt) return OK;
				if (this.#disposing) this.#own({ kind: "disposing" });
				else this.#close("policy-ended", false);
				return OK;
			}
			case "scheduled": {
				if (open?.owner.kind !== "policy" || open.owner.attempt !== event.attempt) return IGNORED;
				this.#continuations.add(event.attempt);
				this.#own({ kind: "continuation", attempt: event.attempt });
				return OK;
			}
			case "claimed": {
				if (open?.owner.kind !== "continuation" || open.owner.attempt !== event.attempt) return IGNORED;
				const state = this.#runs.get(event.run);
				if (!state || state.retired) return IGNORED;
				this.#own({ kind: "run", run: event.run, via: event.attempt }, event.run);
				return OK;
			}
			case "continuation-done": {
				if (!this.#continuations.delete(event.attempt)) return IGNORED;
				if (open?.owner.kind !== "continuation" || open.owner.attempt !== event.attempt) return OK;
				if (this.#disposing) this.#own({ kind: "disposing" });
				else this.#close("continuation-ended", false);
				return OK;
			}
			case "settle": {
				if (!this.owns(event.actor)) return IGNORED;
				this.#close("owner", false);
				return OK;
			}
			case "release": {
				return this.owns(event.actor) ? OK : IGNORED;
			}
			case "dispose-begin": {
				this.#disposing = true;
				for (const park of this.#parks.values()) this.#dropPark(park, "cancelled");
				const owner = this.#open?.owner;
				if (owner && owner.kind !== "run") this.#own({ kind: "disposing" });
				return OK;
			}
			case "cancel": {
				// Follow-up work a cancelled end registered, and the work a handoff left the attempt to (its end is over),
				// is cancelled recovery work: it starts nothing (the scheduler asks before it runs and before it claims).
				const handoff = this.#open?.owner.kind === "handoff" ? this.#open.owner.token : undefined;
				for (const [receipt, token] of this.#receipts) {
					if (this.#ends.has(token) || token === handoff) this.#cancelledReceipts.add(receipt);
				}
				for (const end of this.#ends.values()) end.cancelled = true;
				const current = this.#open;
				if (current) {
					if (current.owner.kind === "run" && !event.final) {
						this.#open = { ...current, pendingCancel: { stopped: event.stopped } };
					} else {
						this.#close("cancelled", current.owner.kind === "end" && current.owner.sent, event.stopped);
					}
				}
				for (const park of this.#parks.values()) this.#dropPark(park, "cancelled");
				return OK;
			}
		}
	}

	/** The parked-on run ended unsent or was retired: its parks resume once their routines have finished too. */
	#wakeParksOn(run: number): void {
		for (const park of this.#parks.values()) if (park.on === run) park.woken = true;
	}

	/**
	 * Releases woken parks whose routines have finished, oldest failure first. A woken park whose routine has not
	 * finished holds back every younger one, so the oldest failure always decides first.
	 */
	#releaseReady(): void {
		const woken = [...this.#parks.values()]
			.filter(park => park.woken)
			.sort((a, b) => a.failureOrdinal - b.failureOrdinal);
		for (const park of woken) {
			if (!park.endDone) return;
			this.#makeReady(park);
		}
	}

	/** Mints the park's resume token, gives it the park's attempt, and queues the resume. */
	#makeReady(park: Park): void {
		this.#parks.delete(park.id);
		const token = ++this.#nextToken;
		this.#ends.set(token, { run: park.run, sent: false, cancelled: false });
		const owner = this.#open?.owner;
		if (owner?.kind === "parked" && owner.park === park.id) {
			this.#own({ kind: "end", run: park.run, token, sent: false });
		}
		this.#ready.push({ park: park.id, token });
	}

	/** Drops a park whose failure decides nothing now; an attempt it still held goes to a disposal or closes. */
	#dropPark(park: Park, why: RetrySettleWhy): void {
		this.#parks.delete(park.id);
		const owner = this.#open?.owner;
		if (owner?.kind !== "parked" || owner.park !== park.id) return;
		if (this.#disposing) this.#own({ kind: "disposing" });
		else this.#close(why, false);
	}

	#own(owner: RetryOwner, holder?: number): void {
		const open = this.#open;
		if (!open) return;
		this.#open = {
			...open,
			owner,
			newestHolder: holder === undefined ? open.newestHolder : Math.max(open.newestHolder, holder),
		};
	}

	#close(why: RetrySettleWhy, sent: boolean, stopped?: boolean): void {
		const open = this.#open;
		if (!open) return;
		if (this.#settled)
			this.#onViolation(`attempt ${open.id} closed in the step that closed ${this.#settled.attempt}`);
		this.#open = undefined;
		this.#settled = {
			attempt: open.id,
			why,
			owner: open.owner,
			sent,
			announced: open.sequenceAnnounced,
			...(stopped === undefined ? {} : { stopped }),
		};
	}

	/** Settles an attempt a cancellation left to its live run, with that cancellation's intent. */
	#closePendingCancel(): boolean {
		const open = this.#open;
		const pending = open?.pendingCancel;
		if (!open || !pending) return false;
		if (open.owner.kind === "run") {
			this.#cancelledRuns.add(open.owner.run);
			if (this.#cancelledRuns.size > CANCELLED_RUN_MEMORY) {
				const oldest = this.#cancelledRuns.values().next().value;
				if (oldest !== undefined) this.#cancelledRuns.delete(oldest);
			}
		}
		this.#close("cancelled", false, pending.stopped);
		return true;
	}

	/** An end actor has authority only while its routine is live and not cancelled; other actors always do here. */
	#endActive(actor: RetryActor): boolean {
		if (actor.kind !== "end") return true;
		const end = this.#ends.get(actor.token);
		return end !== undefined && !end.cancelled;
	}

	#successorsOf(token: number): number {
		let count = 0;
		for (const owner of this.#receipts.values()) if (owner === token) count++;
		return count;
	}

	#newestUnsentRunAfter(ordinal: number): number | undefined {
		let newest: number | undefined;
		for (const [run, state] of this.#runs) {
			if (run > ordinal && !state.sent && !state.retired && (newest === undefined || run > newest)) newest = run;
		}
		return newest;
	}

	/** The ownership invariant: an open attempt has one accountable owner, and every park is on a live run or waking. */
	check(): string | undefined {
		const woken = [...this.#parks.values()].filter(park => park.woken);
		for (const park of this.#parks.values()) {
			if (park.woken) {
				if (!park.endDone && !this.#ends.has(park.byToken)) {
					return `park ${park.id} waits for end ${park.byToken}, which is over`;
				}
				// What `#releaseReady` actually does: it sorts the woken parks by failure ordinal and stops at the
				// first one whose routine has not finished, so a park is held back by an unfinished park of the
				// SAME ordinal as well as an older one. Reading only older ones here called that legitimate state a
				// violation and logged it at ERROR, where log-derived monitors read it (Anthropic-family review,
				// minor 3: the first rewrite was a De Morgan dual of the original and changed nothing).
				// `<=`, not `<`, because `#releaseReady()` stops at the first woken park whose routine has not
				// finished under a sort keyed only on the failure ordinal, so a same-ordinal unfinished park holds
				// this one back too; the tie-break here is a property of that release loop, not of when check() runs.
				// It is deliberately permissive: under a same-ordinal tie it cannot flag a genuinely unresumed ready
				// park, which is the safe direction for an invariant that logs at ERROR. The assertion itself does
				// depend on `check()` running in this same step, right after `#releaseReady()`: anywhere else a
				// ready park legitimately awaits its release.
				const heldBack = woken.some(
					other => other !== park && !other.endDone && other.failureOrdinal <= park.failureOrdinal,
				);
				if (park.endDone && !heldBack) {
					return `park ${park.id} is ready but was not resumed`;
				}
				continue;
			}
			const state = this.#runs.get(park.on);
			if (!state || state.sent || state.retired)
				return `park ${park.id} on run ${park.on}, not live, unretired, unsent`;
		}
		const open = this.#open;
		if (!open) return undefined;
		const owner = open.owner;
		switch (owner.kind) {
			case "policy":
				return owner.attempt === open.id && this.#policies.has(owner.attempt)
					? undefined
					: `policy ${owner.attempt} does not answer for attempt ${open.id}`;
			case "continuation":
				return owner.attempt === open.id && this.#continuations.has(owner.attempt)
					? undefined
					: `continuation ${owner.attempt} does not answer for attempt ${open.id}`;
			case "run":
				return this.#runs.has(owner.run) && !this.#runs.get(owner.run)?.retired
					? undefined
					: `owner run ${owner.run} is not live`;
			case "end":
				return this.#ends.has(owner.token) ? undefined : `owner end ${owner.token} is over`;
			case "parked": {
				const park = this.#parks.get(owner.park);
				return park && park.on === owner.on ? undefined : `parked on ${owner.park}, which is gone`;
			}
			case "handoff":
				return this.#successorsOf(owner.token) > 0 ? undefined : `handoff of end ${owner.token} with no work`;
			case "disposing":
				return this.#disposing ? undefined : "disposing without a disposal";
		}
	}
}

function matches(owner: RetryOwner, actor: RetryActor): boolean {
	switch (actor.kind) {
		case "session":
			return true;
		case "policy":
		case "continuation":
			return owner.kind === actor.kind && owner.attempt === actor.attempt;
		case "run":
			return owner.kind === "run" && owner.run === actor.run;
		case "end":
			return owner.kind === "end" && owner.token === actor.token;
	}
}
