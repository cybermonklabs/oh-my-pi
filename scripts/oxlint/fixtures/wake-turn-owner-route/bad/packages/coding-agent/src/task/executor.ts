// The wake monitor: two task jobs, neither bound by the owner rule, settled outside the owner's report.
export function attachIrcWakeTurnMonitor(session: Session, id: string, ownerId: string): void {
	let wakeJob: { outcome: PromiseWithResolvers<string> } | undefined;
	const registerWakeJob = (): void => {
		const binding = session.lastBinding();
		const outcome = Promise.withResolvers<string>();
		session.jobs.register("task", id, () => outcome.promise, { ownerInstanceId: binding.ownerInstanceId });
		session.jobs.register("task", id, () => outcome.promise, { ownerId });
		wakeJob = { outcome };
	};
	session.onTurnEnd((error?: Error) => {
		registerWakeJob();
		wakeJob?.outcome.resolve("report");
		if (error) wakeJob!.outcome.reject(error);
		finish(wakeJob!.outcome);
	});
}

export async function relayWakeTurnOutput(args: RelayArgs, bus: Bus): Promise<void> {
	for (const source of args.sources) {
		await bus.send({ from: args.id, to: source.from, wakeRelay: true });
		if (source.from === args.ownerReportedId) continue;
	}
	await bus.send({ from: args.id, to: args.ownerReportedId, wakeRelay: true });
}
