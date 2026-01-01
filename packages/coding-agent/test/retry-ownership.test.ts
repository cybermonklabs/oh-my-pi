import { describe, expect, it } from "bun:test";
import {
	type RetryEvent,
	RetryOwnership,
	type RetryResume,
	type RetryStepResult,
} from "@oh-my-pi/pi-coding-agent/session/retry-ownership";

/** A seeded generator (mulberry32): the same seed gives the same event order. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A run end's routine (or a resume's) in progress: the failure it decides, and whether it parked or decided. */
type Routine = { token: number; failureOrdinal: number; parks: number; done: boolean };

/**
 * A model of the session around the transition: live runs (each with the ordinal of its last failed reply), the
 * routines, policies, scheduled continuations, registered successors and other post-prompt work in progress. Every
 * event goes through {@link RetryOwnership.step}; each step's violations are collected, and resumes the transition
 * makes ready start a routine of their own.
 */
class Model {
	readonly violations: string[] = [];
	readonly ownership = new RetryOwnership(violation => this.violations.push(violation));
	ordinal = 0;
	readonly runs = new Map<number, { lastFailure: number; agentEnded: boolean }>();
	readonly routines = new Map<number, Routine>();
	/** The failure each park waits to decide and how often its decision has parked, by park id. */
	readonly parkFailures = new Map<number, { failureOrdinal: number; parks: number }>();
	readonly policies = new Set<number>();
	readonly continuations = new Set<number>();
	/** Receipts of pending follow-up work. */
	readonly successors: number[] = [];
	/** Every end token issued (a run's end or a resume), routine over or not: an empty-stop retry may claim after. */
	readonly endTokens: number[] = [];
	/** Every attempt id the transition began, and the dispositions (advanced or settled) each got. */
	readonly began: number[] = [];
	readonly dispositions = new Map<number, number>();
	readonly resumes: number[] = [];
	/** Whether the open sequence announced a start (it then owes one terminal end), and failures of that obligation. */
	sequenceAnnounced = false;
	readonly obligationErrors: string[] = [];
	disposing = false;
	finalCancelled = false;
	readonly log: string[] = [];
	readonly history: RetryEvent[] = [];

	step(event: RetryEvent): RetryStepResult {
		this.history.push(event);
		const result = this.ownership.step(event);
		this.log.push(`${JSON.stringify(event)} -> ${JSON.stringify(result)}`);
		const { answer, settled } = result;
		if (settled) {
			this.dispose(settled.attempt);
			if (settled.announced !== this.sequenceAnnounced) {
				this.obligationErrors.push(`attempt ${settled.attempt} settled with announced=${settled.announced}`);
			}
			this.sequenceAnnounced = false;
		}
		if (answer.kind === "began") {
			this.began.push(answer.attempt);
			if (answer.advanced !== undefined) this.dispose(answer.advanced);
			else if (this.sequenceAnnounced)
				this.obligationErrors.push(`fresh attempt ${answer.attempt} inherits a start`);
		}
		if (event.type === "announced" && answer.kind === "ok") this.sequenceAnnounced = true;
		for (const resume of result.resumes) this.onResume(resume);
		return result;
	}

	onResume(resume: RetryResume): void {
		this.resumes.push(resume.park);
		const park = this.parkFailures.get(resume.park);
		if (!park) {
			this.violations.push(`resume of unknown park ${resume.park}`);
			return;
		}
		this.endTokens.push(resume.token);
		// The re-park budget carries across resumes.
		this.routines.set(resume.token, {
			token: resume.token,
			failureOrdinal: park.failureOrdinal,
			parks: park.parks,
			done: false,
		});
	}

	dispose(attempt: number): void {
		this.dispositions.set(attempt, (this.dispositions.get(attempt) ?? 0) + 1);
	}

	startRun(): number {
		const run = ++this.ordinal;
		this.runs.set(run, { lastFailure: run, agentEnded: false });
		this.step({ type: "run-started", run });
		return run;
	}

	reply(run: number, output: boolean): void {
		if (output) this.step({ type: "run-sent", run });
		const ordinal = ++this.ordinal;
		const state = this.runs.get(run);
		if (state && !output) state.lastFailure = ordinal;
		this.step({ type: "reply", run, external: false, output });
	}

	agentEnd(run: number): number {
		const state = this.runs.get(run);
		if (state) state.agentEnded = true;
		const { answer } = this.step({ type: "end-begin", run });
		if (answer.kind !== "token") throw new Error("end-begin returned no token");
		this.endTokens.push(answer.token);
		this.routines.set(answer.token, {
			token: answer.token,
			failureOrdinal: state?.lastFailure ?? run,
			parks: 0,
			done: false,
		});
		return answer.token;
	}

	/** A routine decides its failure: eligible → a policy begins; deferred → it parks and finishes. */
	decide(token: number): void {
		const routine = this.routines.get(token);
		if (!routine || routine.done) return;
		routine.done = true;
		const { answer: decision } = this.step({
			type: "decide",
			actor: { kind: "end", token },
			failureOrdinal: routine.failureOrdinal,
			mayDefer: routine.parks < 3,
		});
		if (decision.kind !== "decision") return;
		if (decision.decision === "deferred" && decision.park !== undefined) {
			this.parkFailures.set(decision.park, { failureOrdinal: routine.failureOrdinal, parks: routine.parks + 1 });
		} else if (decision.decision === "eligible") {
			const { answer: began } = this.step({
				type: "begin",
				actor: { kind: "end", token },
				failureOrdinal: routine.failureOrdinal,
			});
			if (began.kind === "began") this.policies.add(began.attempt);
		}
	}

	endDone(token: number, failed: boolean): void {
		this.routines.delete(token);
		this.step({ type: "end-done", token, failed });
	}

	runEnded(run: number): void {
		this.runs.delete(run);
		this.step({ type: "run-ended", run });
	}

	schedule(attempt: number): void {
		const { answer } = this.step({ type: "scheduled", attempt });
		if (answer.kind === "ok") this.continuations.add(attempt);
		this.policyDone(attempt);
	}

	policyDone(attempt: number): void {
		this.policies.delete(attempt);
		this.step({ type: "policy-done", attempt });
	}

	claim(attempt: number): void {
		const run = this.startRun();
		this.step({ type: "claimed", attempt, run });
	}

	/** The empty-stop retry end `token` scheduled claims the agent with a new run. */
	successorClaim(token: number): number {
		const run = this.startRun();
		this.step({ type: "successor-claimed", token, run });
		return run;
	}

	continuationDone(attempt: number): void {
		this.continuations.delete(attempt);
		this.step({ type: "continuation-done", attempt });
	}

	registerSuccessor(token: number): number | undefined {
		const { answer } = this.step({ type: "successor", token });
		if (answer.kind !== "receipt") return undefined;
		this.successors.push(answer.receipt);
		return answer.receipt;
	}

	successorDone(index: number): void {
		const [receipt] = this.successors.splice(index, 1);
		if (receipt !== undefined) this.step({ type: "successor-done", receipt });
	}

	cancel(stopped: boolean, final: boolean): void {
		this.step({ type: "cancel", stopped, final });
		if (final) this.finalCancelled = true;
	}

	/** The fake deadline: every real obligation is discharged in random order until none is left (bounded). */
	drain(next: () => number): void {
		for (let round = 0; round < 5_000; round++) {
			const policies = [...this.policies];
			const continuations = [...this.continuations];
			const routines = [...this.routines.values()];
			const runs = [...this.runs.keys()];
			if (policies.length + continuations.length + routines.length + runs.length + this.successors.length === 0) {
				// A disposal always reaches its final cancellation.
				if (this.disposing && !this.finalCancelled) this.cancel(true, true);
				return;
			}
			const roll = next();
			if (policies.length > 0 && roll < 0.2) {
				if (next() < 0.5) this.schedule(policies[0]!);
				else this.policyDone(policies[0]!);
			} else if (continuations.length > 0 && roll < 0.4) {
				if (next() < 0.5) this.claim(continuations[0]!);
				this.continuationDone(continuations[0]!);
			} else if (routines.length > 0 && roll < 0.6) {
				const routine = routines[0]!;
				if (!routine.done && next() < 0.6) this.decide(routine.token);
				else this.endDone(routine.token, next() < 0.2);
			} else if (runs.length > 0 && roll < 0.8) {
				const run = runs[0]!;
				if (!this.runs.get(run)?.agentEnded && next() < 0.5) this.agentEnd(run);
				else this.runEnded(run);
			} else if (this.successors.length > 0) {
				this.successorDone(0);
			}
		}
		throw new Error("The drain did not finish: an obligation never discharges");
	}
}

function pick<T>(next: () => number, items: readonly T[]): T | undefined {
	return items.length === 0 ? undefined : items[Math.floor(next() * items.length)];
}

/** Events a duplicate delivery may repeat: the callbacks and reports that can arrive twice. */
const REPLAYABLE = new Set<RetryEvent["type"]>([
	"run-sent",
	"run-retired",
	"run-ended",
	"end-done",
	"successor-done",
	"policy-done",
	"scheduled",
	"claimed",
	"successor-claimed",
	"continuation-done",
	"settle",
	"release",
	"cancel",
	"announced",
]);

/** One generated event order: a first failure, random legal events with duplicates, then the drain. */
function runSequence(seed: number, steps: number): Model {
	const next = random(seed);
	const model = new Model();
	const first = model.startRun();
	model.reply(first, false);
	model.agentEnd(first);
	for (let i = 0; i < steps; i++) {
		const runs = [...model.runs.keys()];
		const unended = runs.filter(run => !model.runs.get(run)?.agentEnded);
		const tokens = [...model.routines.keys()];
		const undecided = [...model.routines.values()].filter(routine => !routine.done).map(routine => routine.token);
		const policies = [...model.policies];
		const continuations = [...model.continuations];
		switch (Math.floor(next() * 23)) {
			case 0:
				model.startRun();
				break;
			case 1: {
				const run = pick(next, runs);
				if (run !== undefined) model.step({ type: "run-sent", run });
				break;
			}
			case 2: {
				const run = pick(next, unended);
				if (run !== undefined) model.reply(run, next() < 0.5);
				break;
			}
			case 3: {
				const run = pick(next, unended);
				if (run !== undefined) model.agentEnd(run);
				break;
			}
			case 4: {
				const token = pick(next, undecided);
				if (token !== undefined) model.decide(token);
				break;
			}
			case 5: {
				const token = pick(next, tokens);
				if (token !== undefined) model.step({ type: "settle", actor: { kind: "end", token } });
				break;
			}
			case 6: {
				const token = pick(next, tokens);
				if (token !== undefined) model.endDone(token, next() < 0.3);
				break;
			}
			case 7: {
				const run = pick(next, runs);
				if (run !== undefined) model.runEnded(run);
				break;
			}
			case 8: {
				const run = pick(next, runs);
				if (run !== undefined) model.step({ type: "run-retired", run });
				break;
			}
			case 9: {
				const attempt = pick(next, policies);
				if (attempt !== undefined) model.schedule(attempt);
				break;
			}
			case 10: {
				const attempt = pick(next, policies);
				if (attempt !== undefined) {
					model.step({ type: "settle", actor: { kind: "policy", attempt } });
					model.policyDone(attempt);
				}
				break;
			}
			case 11: {
				// A policy that returns without settling or scheduling (a replaced controller).
				const attempt = pick(next, policies);
				if (attempt !== undefined) model.policyDone(attempt);
				break;
			}
			case 12: {
				const attempt = pick(next, continuations);
				if (attempt !== undefined) model.claim(attempt);
				break;
			}
			case 13: {
				const attempt = pick(next, continuations);
				if (attempt !== undefined) model.continuationDone(attempt);
				break;
			}
			case 14: {
				const token = pick(next, tokens);
				if (token !== undefined) model.registerSuccessor(token);
				break;
			}
			case 15:
				if (model.successors.length > 0) model.successorDone(Math.floor(next() * model.successors.length));
				break;
			case 16:
				model.cancel(next() < 0.5, false);
				break;
			case 17:
				if (!model.disposing) {
					model.disposing = true;
					model.step({ type: "dispose-begin" });
				} else {
					model.cancel(next() < 0.5, false);
				}
				break;
			case 18:
				model.step({ type: "reply", run: undefined, external: true, output: next() < 0.5 });
				break;
			case 19: {
				const open = model.ownership.open;
				if (open) model.step({ type: "announced", attempt: open.id });
				break;
			}
			case 20: {
				const token = pick(next, model.endTokens);
				if (token !== undefined) model.successorClaim(token);
				break;
			}
			default: {
				const earlier = pick(next, model.history);
				if (earlier && REPLAYABLE.has(earlier.type)) model.step(earlier);
			}
		}
	}
	model.drain(next);
	return model;
}

describe("RetryOwnership", () => {
	it("keeps one accountable owner and closes every attempt once over generated event orders", () => {
		for (let seed = 1; seed <= 3_000; seed++) {
			const model = runSequence(seed, 20 + (seed % 41));
			const fail = (reason: string) => new Error(`seed ${seed}: ${reason}\n${model.log.join("\n")}`);
			if (model.violations.length > 0) throw fail(model.violations.join("; "));
			if (model.obligationErrors.length > 0) throw fail(model.obligationErrors.join("; "));
			if (model.ownership.open) throw fail(`attempt ${model.ownership.open.id} left open`);
			if (model.ownership.parked > 0) throw fail(`${model.ownership.parked} park(s) left`);
			if (model.ownership.liveEnds > 0) throw fail(`${model.ownership.liveEnds} end routine(s) left live`);
			if (model.ownership.pendingSuccessors > 0)
				throw fail(`${model.ownership.pendingSuccessors} successor(s) left`);
			for (const attempt of model.began) {
				const count = model.dispositions.get(attempt) ?? 0;
				if (count !== 1) throw fail(`attempt ${attempt} has ${count} dispositions`);
			}
			if (model.dispositions.size !== model.began.length) throw fail("a disposition for an attempt never begun");
			if (new Set(model.resumes).size !== model.resumes.length) throw fail("a park resumed twice");
		}
	});

	function failedEnd(model: Model): { run: number; token: number } {
		const run = model.startRun();
		model.reply(run, false);
		return { run, token: model.agentEnd(run) };
	}

	it("parks a failure on a newer live run without evidence, and resumes it once both have ended", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		const foreign = model.startRun();
		model.decide(token);
		expect(model.ownership.parked).toBe(1);
		model.endDone(token, false);
		model.runEnded(foreign);
		expect(model.resumes).toEqual([1]);
		expect(model.violations).toEqual([]);
	});

	it("records a wake that comes before the parked routine ends, and resumes once at its end (open attempt)", () => {
		const model = new Model();
		const { token: first } = failedEnd(model);
		model.decide(first);
		model.endDone(first, false);
		model.schedule(1);
		model.claim(1);
		const retryRun = [...model.runs.keys()].at(-1)!;
		model.reply(retryRun, false);
		const retryEnd = model.agentEnd(retryRun);
		const foreign = model.startRun();
		model.decide(retryEnd);
		expect(model.ownership.open?.owner.kind).toBe("parked");
		model.runEnded(foreign);
		model.step({ type: "run-ended", run: foreign });
		expect(model.resumes).toEqual([]);
		expect(model.violations).toEqual([]);
		model.endDone(retryEnd, false);
		expect(model.resumes).toEqual([1]);
		expect(model.ownership.open?.owner.kind).toBe("end");
		expect(model.violations).toEqual([]);
	});

	it("records an early wake for a first failure with no attempt open, and resumes once", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		const foreign = model.startRun();
		model.decide(token);
		model.runEnded(foreign);
		expect(model.resumes).toEqual([]);
		model.endDone(token, false);
		expect(model.resumes).toEqual([1]);
		expect(model.violations).toEqual([]);
	});

	it("supersedes a park when the parked-on run sends, including a recorded wake", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		const foreign = model.startRun();
		model.decide(token);
		model.step({ type: "run-sent", run: foreign });
		expect(model.ownership.parked).toBe(0);
		model.endDone(token, false);
		model.runEnded(foreign);
		expect(model.resumes).toEqual([]);
	});

	it("leaves a failure eligible when the newer run already ended without sending", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.runEnded(model.startRun());
		model.decide(token);
		expect(model.ownership.open?.id).toBe(1);
	});

	it("keeps every park and resumes the oldest failure first", () => {
		const model = new Model();
		const older = failedEnd(model);
		const newer = failedEnd(model);
		const foreign = model.startRun();
		model.decide(older.token);
		model.decide(newer.token);
		model.endDone(older.token, false);
		model.endDone(newer.token, false);
		model.runEnded(foreign);
		expect(model.resumes).toEqual([1, 2]);
		expect(model.violations).toEqual([]);
	});

	it("cancels parks and resume tokens, and keeps a live run's attempt until that run exits", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		const foreign = model.startRun();
		model.decide(token);
		model.endDone(token, false);
		model.cancel(true, false);
		model.runEnded(foreign);
		expect(model.resumes).toEqual([]);
		const second = failedEnd(model);
		model.decide(second.token);
		model.endDone(second.token, false);
		model.schedule(1);
		model.claim(1);
		const retryRun = [...model.runs.keys()].at(-1)!;
		model.cancel(true, false);
		expect(model.ownership.open?.owner).toEqual({ kind: "run", run: retryRun, via: 1 });
		// The run's 503 reply settles the cancellation with its intent, whatever the reply says.
		const ordinal = ++model.ordinal;
		model.runs.get(retryRun)!.lastFailure = ordinal;
		expect(model.step({ type: "reply", run: retryRun, external: false, output: false }).settled).toMatchObject({
			why: "cancelled",
			stopped: true,
		});
		const retryEnd = model.agentEnd(retryRun);
		// The cancelled run's own failure starts no fresh retry.
		model.decide(retryEnd);
		expect(model.policies.size).toBe(0);
		expect(model.violations).toEqual([]);
	});

	it("settles a cancellation left to a live run at that run's end, returned with the end's token", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryRun = [...model.runs.keys()].at(-1)!;
		model.cancel(false, false);
		const result = model.step({ type: "end-begin", run: retryRun });
		expect(result.answer.kind).toBe("token");
		expect(result.settled).toMatchObject({ why: "cancelled", stopped: false });
		const end = result.answer.kind === "token" ? result.answer.token : 0;
		expect(model.ownership.isCancelled(end)).toBe(true);
		expect(model.violations).toEqual([]);
	});

	it("ignores an older attempt's continuation callback once a newer attempt is open", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		const direct = model.startRun();
		model.step({ type: "run-sent", run: direct });
		model.reply(direct, false);
		model.decide(model.agentEnd(direct));
		expect(model.ownership.open?.id).toBe(2);
		expect(model.step({ type: "continuation-done", attempt: 1 }).settled).toBeUndefined();
		expect(model.ownership.open?.id).toBe(2);
	});

	it("hands a claimed run's exit without an end back to its continuation", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		model.runEnded([...model.runs.keys()].at(-1)!);
		expect(model.ownership.open?.owner).toEqual({ kind: "continuation", attempt: 1 });
		expect(model.step({ type: "continuation-done", attempt: 1 }).settled?.why).toBe("continuation-ended");
	});

	it("keeps a handoff open for the work its end registered, and settles when that work ends", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryEnd = model.agentEnd([...model.runs.keys()].at(-1)!);
		model.registerSuccessor(retryEnd);
		model.endDone(retryEnd, false);
		expect(model.ownership.open?.owner).toEqual({ kind: "handoff", token: retryEnd });
		model.successorDone(0);
		expect(model.ownership.open).toBeUndefined();
	});

	it("gives the attempt a handoff holds to the run its end's empty-stop retry claims, with no evidence", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryRun = [...model.runs.keys()].at(-1)!;
		const retryEnd = model.agentEnd(retryRun);
		model.registerSuccessor(retryEnd);
		model.endDone(retryEnd, false);
		expect(model.ownership.open?.owner).toEqual({ kind: "handoff", token: retryEnd });
		// The run whose end left the attempt, another end's retry, and a retired run take nothing.
		expect(model.step({ type: "successor-claimed", token: retryEnd, run: retryRun }).answer.kind).toBe("ignored");
		model.runEnded(retryRun);
		const stranger = model.startRun();
		expect(model.step({ type: "successor-claimed", token, run: stranger }).answer.kind).toBe("ignored");
		const retired = model.startRun();
		model.step({ type: "run-retired", run: retired });
		expect(model.step({ type: "successor-claimed", token: retryEnd, run: retired }).answer.kind).toBe("ignored");
		expect(model.ownership.open?.owner).toEqual({ kind: "handoff", token: retryEnd });
		// The retry's run claims the agent and reports no dispatch: it holds the attempt past the work's end.
		const reminderRun = model.successorClaim(retryEnd);
		expect(model.ownership.open?.owner).toEqual({ kind: "run", run: reminderRun });
		model.successorDone(0);
		expect(model.ownership.open?.owner).toEqual({ kind: "run", run: reminderRun });
		// That run's end decides, and closes the attempt once.
		const reminderEnd = model.agentEnd(reminderRun);
		expect(model.ownership.open?.owner).toEqual({ kind: "end", run: reminderRun, token: reminderEnd, sent: false });
		expect(model.step({ type: "settle", actor: { kind: "end", token: reminderEnd } }).settled?.why).toBe("owner");
		expect(model.ownership.open).toBeUndefined();
		expect(model.dispositions.get(1)).toBe(1);
	});

	it("absorbs the attempt into a disposal until its cancellation, whatever runs send meanwhile", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		const foreign = model.startRun();
		model.step({ type: "dispose-begin" });
		model.step({ type: "run-sent", run: foreign });
		expect(model.ownership.open?.owner).toEqual({ kind: "disposing" });
		const { settled } = model.step({ type: "cancel", stopped: true, final: false });
		expect(settled).toMatchObject({ why: "cancelled", stopped: true });
	});

	it("settles an attempt whose run a reset retired, and ignores that run's late evidence", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryRun = [...model.runs.keys()].at(-1)!;
		expect(model.step({ type: "run-retired", run: retryRun }).settled?.why).toBe("run-retired");
		const { token: next } = failedEnd(model);
		model.decide(next);
		const held = model.ownership.open?.owner;
		model.step({ type: "run-sent", run: retryRun });
		expect(model.ownership.open?.owner).toEqual(held);
	});

	// OpenAI-family review of 9bf9797e, P1: the reset settled the attempt (`run-retired`), and the end routine the
	// retired run was already in then opened another attempt of its own, which sent the replacement context
	// installed after the reset. A retired run's end routine has no authority left, whether it began before the
	// reset or after it.
	it.each(["begun before the reset", "begun after the reset"] as const)(
		"gives the end routine of a run a reset retired no authority to open another attempt (%s)",
		order => {
			const model = new Model();
			const { token } = failedEnd(model);
			model.decide(token);
			model.endDone(token, false);
			model.schedule(1);
			model.claim(1);
			const retryRun = [...model.runs.keys()].at(-1)!;
			model.reply(retryRun, false);
			const before = order === "begun before the reset" ? model.agentEnd(retryRun) : undefined;
			expect(model.step({ type: "run-retired", run: retryRun }).settled?.why).toBe("run-retired");
			const end = before ?? model.agentEnd(retryRun);
			model.decide(end);
			expect({ open: model.ownership.open, attempts: model.began.length, violations: model.violations }).toEqual({
				open: undefined,
				attempts: 1,
				violations: [],
			});
		},
	);

	it("refuses evidence from a run older than the attempt's newest holder", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		const older = model.startRun();
		model.claim(1);
		const holder = model.ownership.open?.owner;
		model.step({ type: "run-sent", run: older });
		expect(model.ownership.open?.owner).toEqual(holder);
	});

	it("owes one end for a sequence an earlier attempt announced, after it advanced", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.step({ type: "announced", attempt: 1 });
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryRun = [...model.runs.keys()].at(-1)!;
		model.reply(retryRun, false);
		model.decide(model.agentEnd(retryRun));
		expect(model.ownership.open?.id).toBe(2);
		expect(model.step({ type: "cancel", stopped: true, final: false }).settled).toMatchObject({
			why: "cancelled",
			announced: true,
		});
	});

	it("keeps a handoff open until its second follow-up work ends, even if the first one's end comes twice", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryEnd = model.agentEnd([...model.runs.keys()].at(-1)!);
		const first = model.registerSuccessor(retryEnd)!;
		model.registerSuccessor(retryEnd);
		model.endDone(retryEnd, false);
		model.step({ type: "successor-done", receipt: first });
		model.step({ type: "successor-done", receipt: first });
		expect(model.ownership.open?.owner).toEqual({ kind: "handoff", token: retryEnd });
		model.successorDone(1);
		expect(model.ownership.open).toBeUndefined();
		expect(model.violations).toEqual([]);
	});

	it("holds a younger resume until the older parked routine has finished, then resumes the older first", () => {
		const model = new Model();
		const older = failedEnd(model);
		const newer = failedEnd(model);
		const foreign = model.startRun();
		model.decide(older.token);
		model.decide(newer.token);
		model.endDone(newer.token, false);
		model.runEnded(foreign);
		expect(model.resumes).toEqual([]);
		expect(model.violations).toEqual([]);
		model.endDone(older.token, false);
		expect(model.resumes).toEqual([1, 2]);
		expect(model.violations).toEqual([]);
	});

	it("gives an end whose routine is over no authority to begin or park", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.endDone(token, false);
		expect(
			model.step({ type: "decide", actor: { kind: "end", token }, failureOrdinal: 2, mayDefer: true }).answer,
		).toEqual({ kind: "decision", decision: "not-owner" });
		expect(model.step({ type: "begin", actor: { kind: "end", token }, failureOrdinal: 2 }).answer.kind).toBe(
			"ignored",
		);
		model.startRun();
		expect(
			model.step({ type: "decide", actor: { kind: "end", token }, failureOrdinal: 2, mayDefer: true }).answer,
		).toEqual({ kind: "decision", decision: "not-owner" });
		expect(model.ownership.open).toBeUndefined();
		expect(model.ownership.parked).toBe(0);
	});

	it("cancels the follow-up work a handoff left the attempt to, after its end is over", () => {
		const model = new Model();
		const { token } = failedEnd(model);
		model.decide(token);
		model.endDone(token, false);
		model.schedule(1);
		model.claim(1);
		const retryEnd = model.agentEnd([...model.runs.keys()].at(-1)!);
		const successor = model.registerSuccessor(retryEnd)!;
		model.endDone(retryEnd, false);
		expect(model.ownership.open?.owner).toEqual({ kind: "handoff", token: retryEnd });
		expect(model.ownership.isReceiptCancelled(successor)).toBe(false);
		expect(model.step({ type: "cancel", stopped: false, final: false }).settled?.why).toBe("cancelled");
		expect(model.ownership.isReceiptCancelled(successor)).toBe(true);
		model.successorDone(0);
		expect(model.ownership.isReceiptCancelled(successor)).toBe(false);
		expect(model.violations).toEqual([]);
	});
});
