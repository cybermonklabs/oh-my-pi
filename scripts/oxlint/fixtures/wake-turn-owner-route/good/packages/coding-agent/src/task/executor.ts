import { ircBusReads, wakeRelaySender } from "../irc/bus";

// The wake monitor: one task job bound by the owner rule, settled with the owner's one report; the relay skips the
// owner exactly where the owner's report takes its own route, by the wake job or by IRC.
export function attachIrcWakeTurnMonitor(session: Session, id: string, ownerId: string): void {
	let wakeJob: { outcome: PromiseWithResolvers<string> } | undefined;
	const ownerBinding = (): Binding | undefined => session.bindingOf(ownerId);
	const registerWakeJob = (): void => {
		const binding = ownerBinding();
		if (!binding) return;
		const outcome = Promise.withResolvers<string>();
		session.jobs.register("task", id, () => outcome.promise, { ownerId, ownerInstanceId: binding.ownerInstanceId });
		wakeJob = { outcome };
	};
	const ownerReport = { settle: (job: PromiseWithResolvers<string>) => job.resolve("report") };
	session.onTurnEnd(async (ownerDue: boolean) => {
		registerWakeJob();
		if (wakeJob) ownerReport.settle(wakeJob.outcome);
		else if (ownerDue) await sendUnconfirmedOwnerReport(id, ownerId, "report");
		await relayWakeTurnOutput({
			id,
			sources: session.sources,
			ownerReportedId: wakeJob || ownerDue ? ownerId : undefined,
		});
	});
}

// The wake-turn relay (the file's one send to the bus) answers each waker but the owner, whose report has its own
// route. It reads the bus through the view, which has no `send`, and sends through the bus's one sender.
async function relayWakeTurnOutput(args: RelayArgs): Promise<void> {
	const bus = ircBusReads();
	if (!bus.peers().includes(args.id)) return;
	const sendToWaker = wakeRelaySender();
	for (const source of args.sources) {
		if (source.from === args.ownerReportedId) continue;
		await sendToWaker({ from: args.id, to: source.from, wakeRelay: true });
	}
}
