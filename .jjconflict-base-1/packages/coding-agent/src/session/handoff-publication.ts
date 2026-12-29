import { untilAborted } from "@oh-my-pi/pi-utils";
import type { ConditionalJournalWriteReceipt, JournalOutcome } from "./journal-publication";

const HANDOFF_JOURNAL_CHECK_MS = 5_000;
const RECHECK_MS = 250;

export type HandoffJournalProgress = "waiting" | "checking" | "interrupted" | "saved";

export class HandoffJournalConflictError extends Error {
	constructor() {
		super("The active handoff journal changed. Reopen the session before continuing.");
	}
}

type HandoffSettlement =
	| Extract<JournalOutcome, { kind: "refused" }>
	| { kind: "superseded" }
	| {
			kind: "committed";
			read: NonNullable<Extract<JournalOutcome, { kind: "committed" }>["read"]>;
	  };

export function observeHandoffWrite(
	start: (submitted: () => void) => ConditionalJournalWriteReceipt,
	settle: (outcome: HandoffSettlement, installed: () => void) => void | Promise<void>,
	signal: AbortSignal,
	progress?: (status: HandoffJournalProgress) => void,
): Promise<void> {
	const finished = Promise.withResolvers<void>();
	let timer: Timer | undefined;
	let settled = false;
	let confirmed = false;
	let submitted = false;
	let checking = false;
	const onAbort = () => {
		if (submitted && !settled) progress?.("interrupted");
	};
	const accept = (outcome: JournalOutcome & { superseded?: true }) => {
		if (settled) return;
		const settlement: HandoffSettlement | undefined = outcome.superseded
			? { kind: "superseded" }
			: outcome.kind === "refused"
				? outcome
				: outcome.kind === "committed" && outcome.read
					? { kind: outcome.kind, read: outcome.read }
					: undefined;
		if (!settlement) return;
		settled = true;
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		Promise.resolve()
			.then(() =>
				settle(settlement, () => {
					confirmed = true;
				}),
			)
			.then(finished.resolve, finished.reject);
	};
	const check = () => {
		if (settled || checking) return;
		checking = true;
		void receipt
			.reconcile()
			.then(accept)
			.finally(() => {
				checking = false;
				if (!settled) timer = setTimeout(check, RECHECK_MS).unref();
			});
	};
	progress?.("waiting");
	const receipt = start(() => {
		submitted = true;
		timer = setTimeout(() => {
			if (!signal.aborted) progress?.("checking");
			check();
		}, HANDOFF_JOURNAL_CHECK_MS).unref();
	});
	signal.addEventListener("abort", onAbort, { once: true });
	void receipt.result.then(outcome => {
		accept(outcome);
		if (!settled) {
			clearTimeout(timer);
			if (!signal.aborted) progress?.("checking");
			check();
		}
	}, finished.reject);
	return untilAborted(signal, finished.promise).catch(error => {
		if (confirmed) return finished.promise;
		throw error;
	});
}
