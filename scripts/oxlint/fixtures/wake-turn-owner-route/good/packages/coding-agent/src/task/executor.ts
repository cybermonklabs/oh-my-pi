// The wake monitor: one task job bound by the owner rule, settled with the owner's one report.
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
	session.onTurnEnd(() => {
		registerWakeJob();
		if (wakeJob) ownerReport.settle(wakeJob.outcome);
	});
}

// The wake-turn relay (its one bus.send) answers each waker but the owner, whose report has its own route.
export async function relayWakeTurnOutput(args: RelayArgs, bus: Bus): Promise<void> {
	for (const source of args.sources) {
		if (source.from === args.ownerReportedId) continue;
		const send = async (): Promise<void> => {
			await bus.send({ from: args.id, to: source.from, wakeRelay: true });
		};
		await send();
	}
}
