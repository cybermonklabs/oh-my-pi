// The good tree's monitor and relay, and two more sends: the bus handed to a helper typed with a part of it, and a
// courier whose type is of another file (it may be the bus).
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
// route.
async function relayWakeTurnOutput(args: RelayArgs): Promise<void> {
	const bus = IrcBus.global();
	for (const source of args.sources) {
		if (source.from === args.ownerReportedId) continue;
		const send = async (): Promise<void> => {
			await bus.send({ from: args.id, to: source.from, wakeRelay: true });
		};
		await send();
	}
}

function reviewSendVia(courier: Pick<IrcBus, "send">, message: Parameters<IrcBus["send"]>[0]): Promise<unknown> {
	return courier.send(message);
}

function sendThroughImport(carrier: WakeCourier, message: Parameters<IrcBus["send"]>[0]): Promise<unknown> {
	return carrier.send(message);
}

import type { WakeCourier } from "./wake-courier";
