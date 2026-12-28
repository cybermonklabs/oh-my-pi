import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type {
	ManualPass,
	ManualPassInitiator,
	ManualPassKind,
	ManualPassOutcome,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { handoffCancellation } from "@oh-my-pi/pi-coding-agent/session/session-handoff";

/** A record {@link fakeManualPasses} handed out. */
export interface FakeManualPass extends ManualPass {
	/** The caller's signal it was taken with. */
	readonly callerSignal: AbortSignal | undefined;
	/** How often the caller let it go (`abandonIfUnclaimed`). */
	readonly abandoned: number;
}

/** The fake's `beginManualPass`: the session method's shape, handing out {@link FakeManualPass} records. */
export type BeginFakeManualPass = (
	kind: ManualPassKind,
	initiator: ManualPassInitiator,
	options?: { signal?: AbortSignal; releaseOwner?: "terminal" | "record" },
) => FakeManualPass;

/** The records {@link fakeManualPasses} handed out, and its `beginManualPass`. */
export interface FakeManualPasses {
	readonly passes: FakeManualPass[];
	/** Thrown by every later call while set (a busy or disposed session). */
	refuseWith: Error | undefined;
	/** The newest record still held. */
	readonly current: FakeManualPass | undefined;
	readonly beginManualPass: BeginFakeManualPass;
}

/**
 * `AgentSession.beginManualPass` for a test whose session is a fake. As the session's own: a caller signal that
 * already aborted refuses with the kind's cancellation, `refuseWith` (a busy or disposed session) refuses next, and
 * a record's signal aborts with its caller signal's reason. Nothing claims a record, so `abandonIfUnclaimed` settles
 * it.
 */
export function fakeManualPasses(): FakeManualPasses {
	const passes: FakeManualPass[] = [];
	const state: FakeManualPasses = {
		passes,
		refuseWith: undefined,
		get current() {
			return passes.findLast(pass => pass.outcome === undefined);
		},
		beginManualPass: (kind, initiator, options) => {
			const callerSignal = options?.signal;
			if (callerSignal?.aborted) {
				throw kind === "compact"
					? new CompactionCancelledError(undefined, { cause: callerSignal.reason })
					: handoffCancellation(callerSignal.reason);
			}
			if (state.refuseWith) throw state.refuseWith;
			const controller = new AbortController();
			const settled = Promise.withResolvers<ManualPassOutcome>();
			let outcome: ManualPassOutcome | undefined;
			let abandoned = 0;
			const onCallerAbort = (): void => controller.abort(callerSignal?.reason);
			callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
			const pass: FakeManualPass = {
				id: passes.length + 1,
				kind,
				initiator,
				releaseOwner: options?.releaseOwner ?? "record",
				signal: controller.signal,
				get phase() {
					return outcome === undefined ? "reserved" : "settled";
				},
				settled: settled.promise,
				get outcome() {
					return outcome;
				},
				callerSignal,
				get abandoned() {
					return abandoned;
				},
				abandonIfUnclaimed(value: "cancelled" | "no-op" = "cancelled") {
					abandoned++;
					callerSignal?.removeEventListener("abort", onCallerAbort);
					if (outcome !== undefined) return;
					outcome = value;
					settled.resolve(value);
				},
				release: async () => {},
			};
			passes.push(pass);
			return pass;
		},
	};
	return state;
}
