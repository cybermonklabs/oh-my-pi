import { logger } from "@oh-my-pi/pi-utils";
import type {
	AgentModelCall,
	AgentModelCallRequest,
	AgentPreModelCallResult,
	AgentPreModelCallStop,
	AgentPreModelCallTake,
} from "./types";

/** A held answer once it settled: the stop it gave, copied, or the error it rejected with. */
type Settled = { stop?: AgentPreModelCallStop } | { error: unknown };

/** The declared fields of a stop, copied: a getter, or a write after the answer was held, changes nothing held. */
function copied(answer: AgentPreModelCallResult): Settled {
	try {
		if (!answer?.stop) return {};
		const { reason, requeueUndelivered, accept } = answer;
		return {
			stop: Object.freeze({
				stop: true as const,
				...(reason !== undefined && { reason }),
				...(requeueUndelivered !== undefined && { requeueUndelivered }),
				...(accept !== undefined && { accept }),
			}),
		};
	} catch (error) {
		return { error };
	}
}

/** A thrown value as log text; a value that cannot be printed does not change the gate's answer. */
function printed(error: unknown): string {
	try {
		return error instanceof Error ? error.message : String(error);
	} catch {
		return "(a value that cannot be printed)";
	}
}

/** What a pre-model-call gate answers when it returns: a result, or a promise of one. */
type GateAnswer = AgentPreModelCallResult | void | Promise<AgentPreModelCallResult | void>;
/** A pre-model-call gate given one call: what {@link holdModelCall}'s `ask` calls. */
type CallGate = (call: AgentModelCall) => GateAnswer;

/**
 * One gate's answer for one pre-model call ({@link AgentModelCall.hold}). `call` is what the gate is given: the
 * request's route, its turn-boundary flag and its identity, and a `hold` that takes answers while the gate runs.
 * `ask` calls the gate with it and gives the gate's answer: the first held stop, whatever the gate returned or threw
 * after it; else the throw, then the first held rejection; else what the gate returned. When the gate threw after
 * it held a stop that can refuse (`accept`), a refusal that sends the request throws the gate's error, so the error
 * is not lost when the request goes on.
 *
 * Holds are taken until the gate returns, before anything is awaited: a hold made after that, by a step of an async
 * gate after its first `await` or by a task the gate queued, is ignored (and logged), whether or not an answer held
 * earlier is still waited for. Each held answer is observed when it is held, an ignored one too, so its rejection
 * is never unhandled; a stop is copied when it settles (a stop held as a value, at once), before the caller that
 * awaits it can change it. Each held answer is waited for as a gate that awaits it would: the return to the
 * requested model settles on the run's signal.
 */
export function holdModelCall(request: Pick<AgentModelCall, "model" | "turnBoundary" | "request">): {
	call: AgentModelCall;
	ask(gate: CallGate): Promise<AgentPreModelCallResult>;
} {
	const held: Promise<Settled>[] = [];
	let open = true;
	const call: AgentModelCall = {
		model: request.model,
		turnBoundary: request.turnBoundary,
		request: request.request,
		hold(answer) {
			const settled =
				typeof (answer as Partial<PromiseLike<unknown>> | undefined)?.then === "function"
					? Promise.resolve(answer).then(copied, (error: unknown): Settled => ({ error }))
					: Promise.resolve(copied(answer as AgentPreModelCallResult));
			if (open) held.push(settled);
			else logger.warn("A pre-model-call answer was held after its gate returned; the hold is ignored");
		},
	};
	return {
		call,
		async ask(gate) {
			let answered: GateAnswer;
			let thrown: { error: unknown } | undefined;
			try {
				answered = gate(call);
			} catch (error) {
				thrown = { error };
			} finally {
				// The gate returned: its holds are in. Nothing has been awaited yet.
				open = false;
			}
			let returned: AgentPreModelCallResult;
			if (!thrown) {
				try {
					returned = (await answered) || undefined;
				} catch (error) {
					thrown = { error };
				}
			}
			let rejected: { error: unknown } | undefined;
			for (const answer of held) {
				const settled = await answer;
				if ("error" in settled) {
					rejected ??= settled;
					continue;
				}
				const stop = settled.stop;
				if (!stop) continue;
				if (!thrown) return stop;
				logger.warn("A pre-model-call gate threw after it held a stop; the stop holds", {
					error: printed(thrown.error),
				});
				const accept = stop.accept;
				if (!accept) return stop;
				const error = thrown.error;
				return Object.freeze({
					...stop,
					accept: (taken: AgentModelCallRequest): AgentPreModelCallTake => {
						const verdict = accept(taken);
						if (verdict !== false) return verdict;
						throw error;
					},
				});
			}
			if (thrown) throw thrown.error;
			if (rejected) throw rejected.error;
			return returned;
		},
	};
}
